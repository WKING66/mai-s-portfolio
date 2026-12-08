import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from random import uniform

import httpx
from fastapi import FastAPI
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlmodel.ext.asyncio.session import AsyncSession

from app.api.errors import EXCEPTION_HANDLERS
from app.api.routes import router
from app.config import Settings
from app.contracts.model_catalog import RouteType
from app.contracts.wire import ExecutionRejected
from app.knowledge.client import KnowledgeClient
from app.knowledge.maintenance import KnowledgeMaintenance
from app.knowledge.overview import KnowledgeOverviewReader
from app.knowledge.rag import KnowledgeRag
from app.knowledge.store import KnowledgeStore
from app.knowledge.worker import KnowledgeWorker
from app.provider.model_routing import Candidate, ModelRouting
from app.provider.provider_http import provider_http_client
from app.service.execution import Executions
from app.service.model_catalog import load_candidates
from app.service.prompt_catalog import PromptSnapshot, active_prompts
from app.storage.database import Sessions, create_database, short_transaction
from app.workflow.chat_graph import ConfiguredChat
from app.workflow.portfolio_mcp import PortfolioMcp

logger = logging.getLogger(__name__)
REQUIRED_REVISION = "0016"
STARTUP_TIMEOUT = 15.0


async def wait_for_database(sessions: Sessions) -> None:
    """冷启动短暂不可连时退避重试，版本不足时立即报错。"""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + STARTUP_TIMEOUT
    delay = 0.25
    attempts = 0
    while loop.time() < deadline:
        attempts += 1
        try:
            async with short_transaction(sessions, "startup", seconds=min(3, deadline - loop.time())) as session:
                version_table = await session.scalar(text("SELECT to_regclass('alembic_version')"))
                current = await session.scalar(text("SELECT version_num FROM alembic_version")) if version_table else None
                if current is None or current < REQUIRED_REVISION:
                    raise RuntimeError(f"AI database migration {REQUIRED_REVISION} is required (found {current}).")
            return
        except (SQLAlchemyError, TimeoutError) as error:
            logger.warning("ai_db_startup_retry attempt=%s type=%s", attempts, type(error).__name__)
            await asyncio.sleep(min(uniform(delay / 2, delay), max(0, deadline - loop.time())))
            delay = min(2, delay * 2)
    raise RuntimeError("AI database unavailable within startup budget.")


async def clean_expired_answers(executions: Executions) -> None:
    """独立清理过期正文，暂时断库时延迟到下一次循环。"""
    while True:
        try:
            await executions.expire_answers()
        except (SQLAlchemyError, TimeoutError) as error:
            logger.warning("ai_answer_cleanup_deferred type=%s", type(error).__name__)
            await asyncio.sleep(60)
        else:
            await asyncio.sleep(3600)


def create_app(settings: Settings) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        engine = create_database(str(settings.ai_database_url), settings.ai_db_schema)
        sessions = Sessions(engine, class_=AsyncSession)
        provider_client = provider_http_client()
        java_http = httpx.AsyncClient(
            headers={"Authorization": "Bearer " + settings.ai_server_token.get_secret_value()},
            follow_redirects=False, trust_env=False,
        )
        routing = ModelRouting(provider_client)
        portfolio = PortfolioMcp(java_http, str(settings.java_base_url)) if settings.java_base_url else None
        catalog_client: KnowledgeClient | None = None
        knowledge: KnowledgeRag | None = None
        try:
            await wait_for_database(sessions)

            async def configured_chat(session: AsyncSession) -> tuple[ConfiguredChat, PromptSnapshot] | None:
                candidates = await load_candidates(session, settings, RouteType.CHAT_REPLY)
                if not candidates:
                    return None
                if not routing.available(candidates):
                    raise ExecutionRejected(503, "MODEL_UNAVAILABLE", "模型服务暂不可用。")
                return (
                    ConfiguredChat(
                        routing, candidates, knowledge=knowledge, portfolio=portfolio, catalog_client=catalog_client,
                    ),
                    await active_prompts(session),
                )

            async def embedding_candidates() -> list[Candidate]:
                async with sessions() as session:
                    return await load_candidates(session, settings, RouteType.EMBEDDING)

            executions = Executions(
                sessions,
                configured_chat,
                concurrency=settings.execution_concurrency,
                queue_limit=settings.execution_queue_limit,
                chat_timing_enabled=settings.chat_timing_enabled,
            )
            app.state.executions = executions
            app.state.sessions = sessions
            backgrounds = [
                asyncio.create_task(executions.keep_leases(), name="execution-lease-renewal"),
                asyncio.create_task(executions.sweep_expired(), name="execution-orphan-sweep"),
                asyncio.create_task(clean_expired_answers(executions), name="execution-answer-cleanup"),
            ]
            store = KnowledgeStore(engine)
            rag_client: KnowledgeClient | None = None
            app.state.knowledge_maintenance = None
            if settings.java_base_url:
                client = KnowledgeClient(
                    java_http, str(settings.java_base_url), settings.ai_server_token.get_secret_value(),
                )
                # 公开站点目录与正文 RAG 开关解耦：只要 Java 知识端点可达即提供目录直答视野。
                catalog_client = client
                if settings.knowledge_rag_enabled:
                    rag_client = client
                    knowledge = KnowledgeRag(store, client, embedding_candidates)
                worker = KnowledgeWorker(
                    client, store, routing, embedding_candidates, lambda: len(executions.tasks),
                    threshold=settings.knowledge_sync_chat_threshold,
                    poll_seconds=settings.knowledge_sync_poll_seconds,
                )
                app.state.knowledge_maintenance = KnowledgeMaintenance(
                    store, client, routing, embedding_candidates, worker.yield_to_chat,
                )
                if settings.knowledge_sync_enabled:
                    backgrounds.append(asyncio.create_task(worker.run(), name="knowledge-worker"))
            app.state.knowledge_overview = KnowledgeOverviewReader(
                store, routing, embedding_candidates, rag_client,
            )
            for task in backgrounds:
                task.add_done_callback(log_background_exit)
            try:
                yield
            finally:
                try:
                    # 收尾期间保留续租。只有服务停机才停止知识工作器。
                    await executions.close()
                finally:
                    for task in backgrounds:
                        task.cancel()
                    await asyncio.gather(*backgrounds, return_exceptions=True)
        finally:
            try:
                await asyncio.gather(provider_client.aclose(), java_http.aclose())
            finally:
                await engine.dispose()

    app = FastAPI(
        lifespan=lifespan,
        exception_handlers=EXCEPTION_HANDLERS,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.state.settings = settings
    app.include_router(router)
    return app


def log_background_exit(task: asyncio.Task[None]) -> None:
    if not task.cancelled():
        error = task.exception()
        logger.error(
            "ai_background_exited name=%s type=%s",
            task.get_name(), type(error).__name__ if error else "returned",
        )


def app_factory() -> FastAPI:
    return create_app(Settings())  # pyright: ignore[reportCallIssue]
