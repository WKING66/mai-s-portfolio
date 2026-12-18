import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import (
    AsyncConnection,
    AsyncEngine,
    async_sessionmaker,
    create_async_engine,
)
from sqlmodel.ext.asyncio.session import AsyncSession

from app.config import Settings

Sessions = async_sessionmaker[AsyncSession]
CONTROL_TIMEOUT = 5.0
logger = logging.getLogger(__name__)


class DatabaseBudgetExceeded(SQLAlchemyError):
    """应用数据库预算耗尽，和供应商、HTTP 及调用方取消分开处理。"""


def create_database(database_url: str, schema: str, settings: Settings | None = None) -> AsyncEngine:
    """创建 AI 专用异步引擎，所有业务连接继承 schema 和普通 SQL 预算。"""
    lock = settings.db_lock_timeout_ms if settings else 750
    statement = settings.db_statement_timeout_ms if settings else 3000
    return create_async_engine(
        make_url(database_url).set(drivername="postgresql+psycopg"),
        connect_args={
            "options": f"-c search_path={schema} -c lock_timeout={lock}ms -c statement_timeout={statement}ms",
            "connect_timeout": settings.db_connect_timeout if settings else 2,
        },
        pool_size=settings.db_pool_size if settings else 6,
        max_overflow=settings.db_max_overflow if settings else 2,
        pool_timeout=settings.db_pool_timeout if settings else 1,
        pool_pre_ping=True,
        hide_parameters=True,
    )


@asynccontextmanager
async def database_budget(operation: str, seconds: float) -> AsyncIterator[None]:
    # 只转换本层到期；调用方取消和外部网络超时保留原语义。
    budget = asyncio.timeout(seconds)
    try:
        async with budget:
            yield
    except TimeoutError:
        if not budget.expired():
            raise
        logger.warning("ai_db_budget_exceeded operation=%s", operation)
        raise DatabaseBudgetExceeded(operation) from None


@asynccontextmanager
async def read_session(
    sessions: Sessions, operation: str, *, seconds: float = CONTROL_TIMEOUT,
) -> AsyncIterator[AsyncSession]:
    """读取结束后释放业务连接，预算覆盖 checkout、SQL 和事务清理。"""
    async with database_budget(operation, seconds), sessions() as session:
        yield session


@asynccontextmanager
async def short_transaction(
    sessions: Sessions, operation: str, *, seconds: float = CONTROL_TIMEOUT,
) -> AsyncIterator[AsyncSession]:
    """执行控制事务在限时内提交或回滚并归还连接。"""
    loop = asyncio.get_running_loop()
    # 管理端返回已保存的 ORM 快照，提交后仍需在连接外序列化全部字段。
    async with database_budget(operation, seconds), sessions(expire_on_commit=False) as session, session.begin():
        started = loop.time()
        connection = await session.connection()
        waited = loop.time() - started
        if waited >= 0.2:
            logger.info("ai_db_checkout operation=%s seconds=%.3f", operation, waited)
        # 控制事务短于普通 SQL，退出事务时自动恢复连接级预算。
        await connection.execute(text("SET LOCAL lock_timeout = '750ms'"))
        await connection.execute(text("SET LOCAL statement_timeout = '2000ms'"))
        yield session


@asynccontextmanager
async def database_connection(
    engine: AsyncEngine, operation: str, *, seconds: float = CONTROL_TIMEOUT, write: bool = False,
) -> AsyncIterator[AsyncConnection]:
    """Core 读查询与批次写入共用业务池；批次写扩大语句预算，仍受总期限约束。"""
    scope = engine.begin() if write else engine.connect()
    async with database_budget(operation, seconds), scope as connection:
        if write:
            await connection.execute(text("SET LOCAL statement_timeout = '5000ms'"))
        yield connection
