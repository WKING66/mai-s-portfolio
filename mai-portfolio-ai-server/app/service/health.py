from sqlalchemy.exc import SQLAlchemyError
from sqlmodel import col, select

from app.contracts.model_catalog import ModelRoute
from app.service.execution import Execution, database_unavailable
from app.service.prompt_catalog import active_persona
from app.storage.database import Sessions, short_transaction


async def check_readiness(sessions: Sessions) -> None:
    """检查数据库迁移和生效配置，期间不访问供应商。"""
    try:
        async with short_transaction(sessions, "readiness", seconds=2) as session:
            await session.exec(select(col(Execution.worker_id), col(Execution.lease_expires_at)).limit(1))
            await session.exec(select(col(ModelRoute.id)).limit(1))
            await active_persona(session)
    except (SQLAlchemyError, TimeoutError) as error:
        raise database_unavailable("readiness", error) from error
