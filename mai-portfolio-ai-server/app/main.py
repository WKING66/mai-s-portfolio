import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from random import uniform

import httpx
from fastapi import FastAPI
from pydantic import AnyHttpUrl, ValidationError
from pydantic_settings import SettingsError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlmodel.ext.asyncio.session import AsyncSession

from app.api.errors import EXCEPTION_HANDLERS
from app.api.routes import router
from app.config import Settings
from app.contracts.model_catalog import ChatParameters, RouteType
from app.contracts.wire import ExecutionRejected
from app.knowledge.client import KnowledgeClient
from app.knowledge.maintenance import KnowledgeMaintenance
from app.knowledge.overview import KnowledgeOverviewReader
from app.knowledge.rag import KnowledgeRag
from app.knowledge.store import KnowledgeStore
from app.knowledge.worker import KnowledgeWorker
from app.provider.embedding import STRUCTURED_PREPROCESS_VERSION
from app.provider.model_routing import Candidate, ModelRouting
from app.provider.provider_http import provider_http_client
from app.service.background import KNOWLEDGE_TASK, BackgroundHealth
from app.service.execution import Executions
from app.service.model_catalog import load_candidates, route_models
from app.service.prompt_catalog import PromptSnapshot, active_prompts
from app.storage.database import (
    Sessions,
    create_database,
    read_session,
    short_transaction,
)
from app.workflow.chat_graph import ConfiguredChat
from app.workflow.portfolio_mcp import PortfolioMcp

logger = logging.getLogger(__name__)
REQUIRED_REVISION = "0016"
STARTUP_TIMEOUT = 15.0


async def wait_for_database(sessions: Sessions, *, production: bool = False) -> None:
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
                    raise RuntimeError(f"AI database migration {REQUIRED_REVISION} is required.")
            return
        except (SQLAlchemyError, TimeoutError) as error:
            if production:
                raise RuntimeError("AI_DATABASE_STARTUP_UNAVAILABLE") from None
            logger.warning("ai_db_startup_retry attempt=%s type=%s", attempts, type(error).__name__)
            await asyncio.sleep(min(uniform(delay / 2, delay), max(0, deadline - loop.time())))
            delay = min(2, delay * 2)
    raise RuntimeError("AI database unavailable within startup budget.")


async def clean_expired_answers(executions: Executions, health: BackgroundHealth) -> None:
    """独立清理过期正文，暂时断库时延迟到下一次循环。"""
    while True:
        try:
            await executions.expire_answers()
        except (SQLAlchemyError, TimeoutError) as error:
            health.report("execution-answer-cleanup", False)
            logger.warning("ai_answer_cleanup_deferred type=%s", type(error).__name__)
            await asyncio.sleep(60)
        else:
            health.report("execution-answer-cleanup", True)
            await asyncio.sleep(3600)


def create_app(settings: Settings) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        engine = create_database(str(settings.ai_database_url), settings.ai_db_schema, settings)
        sessions = Sessions(engine, class_=AsyncSession, expire_on_commit=False)
        provider_client = provider_http_client()
        java_http = httpx.AsyncClient(
            headers={"Authorization": "Bearer " + settings.ai_server_token.get_secret_value()},
            follow_redirects=False, trust_env=False,
        )
        routing = ModelRouting(provider_client, stream_idle_seconds=settings.stream_idle_seconds)
        portfolio = PortfolioMcp(java_http, str(settings.java_base_url)) if settings.java_base_url else None
        catalog_client: KnowledgeClient | None = None
        knowledge: KnowledgeRag | None = None
        try:
            production = settings.ai_environment == "prod"
            await wait_for_database(sessions, production=production)
            if production:
                await verify_production_database(sessions, settings, routing)

            health = BackgroundHealth(knowledge_enabled=settings.knowledge_sync_enabled)
            app.state.background_health = health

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
                async with read_session(sessions, "embedding_candidates") as session:
                    return await load_candidates(session, settings, RouteType.EMBEDDING)

            executions = Executions(
                sessions,
                configured_chat,
                concurrency=settings.execution_concurrency,
                queue_limit=settings.execution_queue_limit,
                chat_timing_enabled=settings.chat_timing_enabled,
                stream_total_seconds=settings.stream_total_seconds,
            )
            app.state.executions = executions
            app.state.sessions = sessions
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
                    health.start(KNOWLEDGE_TASK, worker.run(health))
            app.state.knowledge_overview = KnowledgeOverviewReader(
                store, routing, embedding_candidates, rag_client,
            )
            health.start("execution-lease-renewal", executions.keep_leases(health))
            health.start("execution-orphan-sweep", executions.sweep_expired(health))
            health.start("execution-answer-cleanup", clean_expired_answers(executions, health))
            try:
                yield
            finally:
                health.closing = True
                try:
                    # 收尾期间保留续租。只有服务停机才停止知识工作器。
                    await executions.close()
                finally:
                    await health.stop()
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


async def verify_production_database(sessions: Sessions, settings: Settings, routing: ModelRouting) -> None:
    """真实验证扩展权限、活动指针与全部生效路由密钥，不向供应商发起调用。"""
    try:
        async with short_transaction(sessions, "startup_configuration") as session:
            await session.execute(text("""
                SELECT '[1]'::public.vector OPERATOR(public.<=>) '[1]'::public.vector,
                       public.similarity('startup', 'startup')
            """))
            (await session.execute(text("SELECT space_key FROM knowledge_space_pointer WHERE id = 1"))).one()
            await active_prompts(session)
            chat = await load_candidates(session, settings, RouteType.CHAT_REPLY)
            embedding = await load_candidates(session, settings, RouteType.EMBEDDING)
            await validate_route_members(session, RouteType.CHAT_REPLY, chat)
            await validate_route_members(session, RouteType.EMBEDDING, embedding)
            validate_production_routes(chat, embedding, routing)
    except Exception as error:  # noqa: BLE001 - 启动异常不得携带 SQL、连接串或配置原文
        raise RuntimeError(f"AI_STARTUP_CONFIGURATION_INVALID: {type(error).__name__}") from None


async def validate_route_members(session: AsyncSession, route: RouteType, candidates: list[Candidate]) -> None:
    if len(candidates) != len(await route_models(session, route)):
        raise ValueError("An active route is incomplete.")


def validate_production_routes(chat: list[Candidate], embedding: list[Candidate], routing: ModelRouting) -> None:
    options = routing.embedding_options(embedding, STRUCTURED_PREPROCESS_VERSION)
    if not chat or not embedding or len(options) != len(embedding):
        raise ValueError("Required route is missing.")
    for candidate in chat:
        ChatParameters.model_validate(candidate.config)
    for candidate in [*chat, *embedding]:
        url = AnyHttpUrl(candidate.base_url)
        if url.username or url.password or url.query or url.fragment or not candidate.api_key.get_secret_value().strip():
            raise ValueError("Invalid provider route.")


def app_factory() -> FastAPI:
    try:
        settings = Settings()  # pyright: ignore[reportCallIssue]
    except ValidationError as error:
        fields = ", ".join(".".join(map(str, item["loc"])) for item in error.errors(include_input=False))
        raise RuntimeError(f"AI_STARTUP_SETTINGS_INVALID: {fields or 'configuration'}") from None
    except SettingsError:
        raise RuntimeError("AI_STARTUP_SETTINGS_INVALID: settings source") from None
    if "ai_environment" not in settings.model_fields_set:
        raise RuntimeError("AI_STARTUP_SETTINGS_INVALID: AI_ENVIRONMENT")
    return create_app(settings)
