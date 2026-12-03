import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker, create_async_engine
from sqlmodel.ext.asyncio.session import AsyncSession

Sessions = async_sessionmaker[AsyncSession]
CONTROL_TIMEOUT = 5.0
logger = logging.getLogger(__name__)


def create_database(database_url: str, schema: str) -> AsyncEngine:
    """创建 AI 专用异步引擎，连接只解析 AI 自有 schema。"""
    return create_async_engine(
        make_url(database_url).set(drivername="postgresql+psycopg"),
        connect_args={"options": f"-c search_path={schema}", "connect_timeout": 2},
        pool_size=12,
        max_overflow=4,
        pool_timeout=1,
        pool_pre_ping=True,
        hide_parameters=True,
    )


@asynccontextmanager
async def short_transaction(
    sessions: Sessions, operation: str, *, seconds: float = CONTROL_TIMEOUT,
) -> AsyncIterator[AsyncSession]:
    """为执行控制和探活限时，退出时提交或回滚并归还连接。"""
    loop = asyncio.get_running_loop()
    async with asyncio.timeout(seconds), sessions.begin() as session:
        started = loop.time()
        try:
            connection = await session.connection()
        except (SQLAlchemyError, asyncio.CancelledError) as error:
            logger.warning("ai_db_checkout_failed operation=%s type=%s", operation, type(error).__name__)
            raise
        waited = loop.time() - started
        if waited >= 0.2:
            logger.info("ai_db_checkout operation=%s seconds=%.3f", operation, waited)
        # 本地超时随事务结束恢复，知识同步和向量检索继续使用各自的预算。
        await connection.execute(text("SET LOCAL lock_timeout = '750ms'"))
        await connection.execute(text("SET LOCAL statement_timeout = '2000ms'"))
        yield session
