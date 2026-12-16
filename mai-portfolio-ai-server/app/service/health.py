from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from app.contracts.model_catalog import ModelRoute, RouteType
from app.contracts.wire import ExecutionRejected
from app.service.execution import Execution, database_unavailable
from app.service.prompt_catalog import active_persona
from app.storage.database import Sessions, short_transaction


async def check_readiness(sessions: Sessions, *, production: bool = False) -> None:
    """检查数据库迁移和生效配置，期间不访问供应商。"""
    try:
        async with short_transaction(sessions, "readiness", seconds=2) as session:
            await session.exec(select(col(Execution.worker_id), col(Execution.lease_expires_at)).limit(1))
            await session.exec(select(col(ModelRoute.id)).limit(1))
            await active_persona(session)
            if production:
                await check_production_readiness(session)
    except (SQLAlchemyError, TimeoutError) as error:
        raise database_unavailable("readiness", error) from error


async def check_production_readiness(session: AsyncSession) -> None:
    routes = await session.exec(select(col(ModelRoute.type)).where(col(ModelRoute.is_removed).is_(False)).distinct())
    if not {RouteType.CHAT_REPLY, RouteType.EMBEDDING} <= set(routes.all()):
        raise ExecutionRejected(503, "MODEL_UNAVAILABLE", "Required routes are missing.")
    result = await session.execute(text("SELECT id FROM knowledge_space_pointer WHERE id = 1"))
    if result.scalar_one_or_none() is None:
        raise ExecutionRejected(503, "KNOWLEDGE_UNAVAILABLE", "Knowledge pointer is missing.")
