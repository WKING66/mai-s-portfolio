import asyncio
from collections.abc import Sequence
from datetime import UTC, datetime
from decimal import Decimal

from cryptography.fernet import InvalidToken
from httpx import URL, AsyncClient, HTTPError
from pydantic import BaseModel, SecretStr, ValidationError

from .contracts import WalletBalance, WalletProvider, WalletsView, WalletView
from .crypto import decrypt_provider_key
from .provider_http import provider_http_client

WALLET_BATCH_SIZE = 3
WALLET_QUERY_TIMEOUT = 3.0
# Spring 的读取超时为 5 秒，预留转发与序列化时间。
WALLET_READ_TIMEOUT = 4.0


class DeepSeekBalance(BaseModel):
    currency: str
    total_balance: Decimal


class DeepSeekWallet(BaseModel):
    balance_infos: list[DeepSeekBalance]


class WalletReader:
    def __init__(self) -> None:
        self.last_success: dict[tuple[int, int], WalletView] = {}

    async def read_providers(
        self, providers: Sequence[WalletProvider], encryption_key: SecretStr, *, deadline: float,
    ) -> WalletsView:
        wallets, queries = self._plan_queries(providers)
        if queries and asyncio.get_running_loop().time() < deadline:
            await self._refresh_wallets(queries, encryption_key, deadline)
        return WalletsView(wallets=wallets)

    def _plan_queries(
        self, providers: Sequence[WalletProvider],
    ) -> tuple[list[WalletView], list[tuple[WalletProvider, WalletView]]]:
        groups: dict[tuple[str, str | int], list[WalletProvider]] = {}
        for provider in providers:
            identity = provider.wallet_key if provider.wallet_key is not None else provider.id
            groups.setdefault((provider.provider_code, identity), []).append(provider)

        wallets: list[WalletView] = []
        queries: list[tuple[WalletProvider, WalletView]] = []
        for group in groups.values():
            first = group[0]
            view = WalletView(
                provider_code=first.provider_code,
                wallet_key=first.wallet_key,
                provider_ids=[provider.id for provider in group],
                status="unsupported",
                balances=[],
            )
            wallets.append(view)
            candidate = next(
                (provider for provider in group
                 if URL(provider.base_url).host == "api.deepseek.com" and provider.api_key),
                None,
            )
            if candidate is None:
                continue
            # 先准备降级结果，排队中的钱包超过总时限也能正常返回。
            previous = self.last_success.get((candidate.id, candidate.revision))
            view.status = "stale" if previous else "unavailable"
            if previous:
                view.balances = previous.balances
                view.queried_at = previous.queried_at
            queries.append((candidate, view))
        return wallets, queries

    async def _refresh_wallets(
        self, queries: list[tuple[WalletProvider, WalletView]], encryption_key: SecretStr, deadline: float,
    ) -> None:
        try:
            # 和站点读取配置共用同一截止点，排队等待和后续批次只使用剩余时间。
            async with asyncio.timeout_at(deadline), provider_http_client() as http:
                for start in range(0, len(queries), WALLET_BATCH_SIZE):
                    batch = queries[start : start + WALLET_BATCH_SIZE]
                    await asyncio.gather(
                        *(self._refresh(http, encryption_key, candidate, view) for candidate, view in batch)
                    )
        except TimeoutError:
            # 总时限取消当批未完成的请求，已经取得的余额继续返回。
            pass

    async def _refresh(
        self, http: AsyncClient, encryption_key: SecretStr, candidate: WalletProvider, view: WalletView,
    ) -> None:
        assert candidate.api_key is not None
        try:
            api_key = decrypt_provider_key(encryption_key, candidate.api_key)
            async with asyncio.timeout(WALLET_QUERY_TIMEOUT):
                response = await http.get(
                    "https://api.deepseek.com/user/balance",
                    headers={"Authorization": f"Bearer {api_key.get_secret_value()}"},
                    timeout=WALLET_QUERY_TIMEOUT,
                )
            response.raise_for_status()
            payload = DeepSeekWallet.model_validate_json(response.content)
        except (TimeoutError, HTTPError, ValidationError, ValueError, InvalidToken):
            return

        view.status = "available"
        view.balances = [
            WalletBalance(currency=balance.currency, total_balance=balance.total_balance)
            for balance in payload.balance_infos
        ]
        view.queried_at = datetime.now(UTC)
        cache_key = (candidate.id, candidate.revision)
        # 慢请求返回时，保留并行刷新已经写入的更新配置。
        if any(provider_id == candidate.id and revision > candidate.revision
               for provider_id, revision in self.last_success):
            return
        self.last_success = {
            key: prior for key, prior in self.last_success.items() if key[0] != candidate.id
        }
        self.last_success[cache_key] = view
