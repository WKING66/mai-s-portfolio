import asyncio
from collections.abc import Awaitable, Callable

import pytest
from httpx import AsyncClient, MockTransport, Request, Response
from pydantic import SecretStr

from app.gateway import wallet_reader
from app.gateway.public import WalletProvider, WalletReader

KEY = SecretStr("unused-by-protocol-fixture")


def provider(identifier: int, wallet: str | None = None, *, supported: bool = True) -> WalletProvider:
    return WalletProvider(
        id=identifier,
        provider_code="deepseek",
        base_url="https://api.deepseek.com" if supported else "https://api.example.com",
        wallet_key=wallet,
        api_key=str(identifier),
        revision=0,
    )


def mock_provider_http(
    monkeypatch: pytest.MonkeyPatch, handler: Callable[[Request], Awaitable[Response]],
) -> None:
    monkeypatch.setattr(wallet_reader, "decrypt_provider_key", lambda _, value: SecretStr(value))
    monkeypatch.setattr(
        wallet_reader, "provider_http_client", lambda: AsyncClient(transport=MockTransport(handler))
    )


def available_balance() -> Response:
    return Response(200, json={"balance_infos": [{"currency": "CNY", "total_balance": "12.34"}]})


def test_queries_three_distinct_wallets_per_batch(monkeypatch: pytest.MonkeyPatch) -> None:
    async def check() -> None:
        first_batch_started = asyncio.Event()
        started: list[int] = []
        completed: set[int] = set()

        async def respond(request: Request) -> Response:
            identifier = int(request.headers["Authorization"].removeprefix("Bearer "))
            started.append(identifier)
            if identifier in (1, 2, 3):
                if len(started) == 3:
                    first_batch_started.set()
                await first_batch_started.wait()
            else:
                assert completed == {1, 2, 3}
            completed.add(identifier)
            return available_balance()

        mock_provider_http(monkeypatch, respond)
        providers = (
            provider(1, "shared"), provider(2), provider(3), provider(4, "shared"),
            provider(5), provider(6, supported=False),
        )
        result = await asyncio.wait_for(
            WalletReader().read_providers(providers, KEY, deadline=asyncio.get_running_loop().time() + 4), 1.0,
        )

        assert started == [1, 2, 3, 5]
        assert [wallet.provider_ids for wallet in result.wallets] == [[1, 4], [2], [3], [5], [6]]
        assert [wallet.status for wallet in result.wallets] == ["available"] * 4 + ["unsupported"]

    asyncio.run(check())


def test_total_timeout_preserves_completed_and_cached_wallets(monkeypatch: pytest.MonkeyPatch) -> None:
    async def check() -> None:
        second_read = False
        cancelled: set[int] = set()
        started: list[int] = []

        async def respond(request: Request) -> Response:
            identifier = int(request.headers["Authorization"].removeprefix("Bearer "))
            if second_read:
                started.append(identifier)
                if identifier != 1:
                    try:
                        await asyncio.Event().wait()
                    finally:
                        cancelled.add(identifier)
            return available_balance()

        mock_provider_http(monkeypatch, respond)
        reader = WalletReader()
        loop = asyncio.get_running_loop()
        cached = await reader.read_providers([provider(2)], KEY, deadline=loop.time() + 1)
        second_read = True
        result = await asyncio.wait_for(
            reader.read_providers([provider(i) for i in range(1, 5)], KEY, deadline=loop.time() + 0.15),
            1.0,
        )

        assert started == [1, 2, 3]
        assert cancelled == {2, 3}
        assert [wallet.status for wallet in result.wallets] == [
            "available", "stale", "unavailable", "unavailable",
        ]
        assert result.wallets[1].balances == cached.wallets[0].balances
        assert result.wallets[1].queried_at == cached.wallets[0].queried_at

    asyncio.run(check())


def test_late_old_revision_cannot_replace_new_wallet_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    async def check() -> None:
        old_started = asyncio.Event()
        release_old = asyncio.Event()
        deny = False

        async def respond(request: Request) -> Response:
            if deny:
                return Response(503)
            if request.headers["Authorization"] == "Bearer 1":
                old_started.set()
                await release_old.wait()
            return available_balance()

        mock_provider_http(monkeypatch, respond)
        reader = WalletReader()
        deadline = asyncio.get_running_loop().time() + 3
        current = WalletProvider(1, "deepseek", None, "https://api.deepseek.com", "new-key", 1)
        old = asyncio.create_task(reader.read_providers([provider(1)], KEY, deadline=deadline))
        await asyncio.wait_for(old_started.wait(), 1)
        refreshed = await reader.read_providers([current], KEY, deadline=deadline)
        release_old.set()
        assert (await old).wallets[0].status == "available"
        assert refreshed.wallets[0].status == "available"
        deny = True
        stale = await reader.read_providers([current, provider(1, "old")], KEY, deadline=deadline)
        assert [wallet.status for wallet in stale.wallets] == ["stale", "unavailable"]
        assert stale.wallets[0].balances == refreshed.wallets[0].balances

    asyncio.run(check())


@pytest.mark.parametrize("explicit_delete", [False, True])
def test_removed_provider_cannot_repopulate_cache(
    monkeypatch: pytest.MonkeyPatch, explicit_delete: bool,
) -> None:
    async def check() -> None:
        refresh_started = asyncio.Event()
        release_refresh = asyncio.Event()
        block = False

        async def respond(request: Request) -> Response:
            if block and request.headers["Authorization"] == "Bearer 1":
                refresh_started.set()
                await release_refresh.wait()
            return available_balance()

        mock_provider_http(monkeypatch, respond)
        reader = WalletReader()
        providers = [provider(1), provider(2)]
        deadline = asyncio.get_running_loop().time() + 3
        await reader.read_providers(providers, KEY, deadline=deadline)
        block = True
        pending = asyncio.create_task(reader.read_providers(providers, KEY, deadline=deadline))
        try:
            await asyncio.wait_for(refresh_started.wait(), 1)
            if explicit_delete:
                reader.invalidate_provider(1)
            else:
                await reader.read_providers(providers[1:], KEY, deadline=deadline)
            assert set(reader.last_success) == {(2, 0)}
        finally:
            release_refresh.set()
            await pending

        assert set(reader.last_success) == {(2, 0)}

    asyncio.run(check())


@pytest.mark.parametrize("explicit_delete", [False, True])
def test_older_snapshot_cannot_restore_removed_provider(
    monkeypatch: pytest.MonkeyPatch, explicit_delete: bool,
) -> None:
    async def check() -> None:
        async def respond(_: Request) -> Response:
            return available_balance()

        mock_provider_http(monkeypatch, respond)
        reader = WalletReader()
        deadline = asyncio.get_running_loop().time() + 3
        generation = reader.begin_snapshot()
        if explicit_delete:
            reader.invalidate_provider(1)
        else:
            await reader.read_providers([], KEY, deadline=deadline)

        await reader.read_providers([provider(1)], KEY, deadline=deadline, snapshot_generation=generation)
        assert not reader.last_success

    asyncio.run(check())


def test_second_batch_uses_the_first_batch_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    async def check() -> None:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 0.3
        started = []
        cancelled = []

        async def respond(request: Request) -> Response:
            identifier = int(request.headers["Authorization"].removeprefix("Bearer "))
            started.append(identifier)
            if identifier <= 3:
                await asyncio.sleep(0.1)
                return available_balance()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.append(identifier)

        mock_provider_http(monkeypatch, respond)
        result = await asyncio.wait_for(
            WalletReader().read_providers([provider(i) for i in range(1, 5)], KEY, deadline=deadline),
            1.0,
        )
        assert started == [1, 2, 3, 4]
        assert cancelled == [4]
        assert [wallet.status for wallet in result.wallets] == ["available"] * 3 + ["unavailable"]

    asyncio.run(check())
