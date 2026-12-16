import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from typing import Literal

from cryptography.fernet import InvalidToken
from httpx import URL, AsyncClient, HTTPError
from pydantic import BaseModel, ValidationError
from sqlmodel import col, select

from app.config import Settings, decrypt_provider_key
from app.contracts.model_catalog import ModelProvider
from app.contracts.wire import WireModel
from app.provider.provider_http import provider_http_client
from app.storage.database import Sessions, read_session

WALLET_BATCH_SIZE = 3
WALLET_QUERY_TIMEOUT = 3.0
# Spring 的读取超时为 5 秒，预留转发与序列化时间。
WALLET_READ_TIMEOUT = 4.0


class DeepSeekBalance(BaseModel):
    currency: str
    total_balance: Decimal


class DeepSeekWallet(BaseModel):
    balance_infos: list[DeepSeekBalance]


class WalletBalance(WireModel):
    currency: str
    total_balance: Decimal


class WalletView(WireModel):
    provider_code: str
    wallet_key: str | None
    provider_ids: list[int]
    status: Literal["available", "stale", "unavailable", "unsupported"]
    balances: list[WalletBalance]
    queried_at: datetime | None = None


class WalletsView(WireModel):
    wallets: list[WalletView]


@dataclass(frozen=True, slots=True)
class WalletProvider:
    id: int
    provider_code: str
    wallet_key: str | None
    base_url: str
    api_key: str | None
    revision: int


class WalletReader:
    def __init__(self) -> None:
        self.last_success: dict[tuple[int, int], WalletView] = {}

    async def read(self, sessions: Sessions, settings: Settings) -> WalletsView:
        deadline = asyncio.get_running_loop().time() + WALLET_READ_TIMEOUT
        # 仅保留不可变配置，查供应商余额前归还业务池连接。
        async with read_session(sessions, "wallet_config", seconds=WALLET_READ_TIMEOUT) as session:
            result = await session.exec(select(ModelProvider).order_by(col(ModelProvider.id)))
            providers = [
                WalletProvider(p.id, p.provider_code, p.wallet_key, p.base_url, p.api_key, p.revision)
                for p in result.all() if p.id is not None
            ]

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

        async with provider_http_client() as http:
            try:
                async with asyncio.timeout_at(deadline):
                    for start in range(0, len(queries), WALLET_BATCH_SIZE):
                        batch = queries[start : start + WALLET_BATCH_SIZE]
                        await asyncio.gather(
                            *(self._refresh(http, settings, candidate, view) for candidate, view in batch)
                        )
            except TimeoutError:
                # 总时限取消当批未完成的请求，已经取得的余额继续返回。
                pass
        return WalletsView(wallets=wallets)

    async def _refresh(
        self, http: AsyncClient, settings: Settings, candidate: WalletProvider, view: WalletView,
    ) -> None:
        assert candidate.api_key is not None
        try:
            api_key = decrypt_provider_key(settings, candidate.api_key)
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
