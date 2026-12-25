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

        self._provider_tokens: dict[int, object] = {}
        self._snapshot_generation = 0
        self._latest_snapshot = 0

    def begin_snapshot(self) -> int:
        self._snapshot_generation += 1
        return self._snapshot_generation

    def invalidate_provider(self, provider_id: int) -> None:
        self._provider_tokens.pop(provider_id, None)
        self.last_success = {key: view for key, view in self.last_success.items() if key[0] != provider_id}
        # 删除提交前已发起的目录读取也可能包含旧供应商，禁止它更新缓存。
        self._latest_snapshot = self.begin_snapshot()

    def _snapshot_tokens(
        self, providers: Sequence[WalletProvider], generation: int | None,
    ) -> dict[int, object]:
        generation = generation if generation is not None else self.begin_snapshot()
        # 较早发起的目录读取可能晚返回，不能覆盖已采用的快照。
        if generation < self._latest_snapshot:
            return {}
        self._latest_snapshot = generation
        provider_ids = {provider.id for provider in providers}
        self.last_success = {key: view for key, view in self.last_success.items() if key[0] in provider_ids}
        # 同一供应商保留令牌，移出目录后，旧查询即使晚返回也无法回写。
        self._provider_tokens = {
            provider_id: self._provider_tokens.get(provider_id, object()) for provider_id in provider_ids
        }
        return self._provider_tokens.copy()

    async def read_providers(
        self, providers: Sequence[WalletProvider], encryption_key: SecretStr, *, deadline: float,
        snapshot_generation: int | None = None,
    ) -> WalletsView:
        tokens = self._snapshot_tokens(providers, snapshot_generation)
        wallets, queries = self._plan_queries(providers)
        if queries and asyncio.get_running_loop().time() < deadline:
            await self._refresh_wallets(queries, encryption_key, deadline, tokens)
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
        tokens: dict[int, object],
    ) -> None:
        try:
            # 和站点读取配置共用同一截止点，排队等待和后续批次只使用剩余时间。
            async with asyncio.timeout_at(deadline), provider_http_client() as http:
                for start in range(0, len(queries), WALLET_BATCH_SIZE):
                    batch = queries[start : start + WALLET_BATCH_SIZE]
                    await asyncio.gather(
                        *(self._refresh(http, encryption_key, candidate, view, tokens.get(candidate.id))
                          for candidate, view in batch)
                    )
        except TimeoutError:
            # 总时限取消当批未完成的请求，已经取得的余额继续返回。
            pass

    async def _refresh(
        self, http: AsyncClient, encryption_key: SecretStr, candidate: WalletProvider, view: WalletView,
        token: object | None,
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
        if token is None or self._provider_tokens.get(candidate.id) is not token:
            return
        cache_key = (candidate.id, candidate.revision)
        # 慢请求返回时，保留并行刷新已经写入的更新配置。
        if any(provider_id == candidate.id and revision > candidate.revision
               for provider_id, revision in self.last_success):
            return
        self.last_success = {
            key: prior for key, prior in self.last_success.items() if key[0] != candidate.id
        }
        self.last_success[cache_key] = view
