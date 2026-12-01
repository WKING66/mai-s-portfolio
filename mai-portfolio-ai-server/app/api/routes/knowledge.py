"""提供 Java OWNER 代理消费的内部向量空间只读接口。"""

import asyncio

import httpx
from fastapi import APIRouter, Depends, Request
from pydantic import ValidationError
from sqlalchemy.exc import SQLAlchemyError

from app.api.dependencies import require_server
from app.contracts.wire import ExecutionRejected
from app.knowledge.overview import KnowledgeOverviewReader, SpaceOverview

router = APIRouter(prefix="/knowledge", dependencies=[Depends(require_server)])


@router.get("/vector-space")
async def vector_space(request: Request) -> SpaceOverview:
    reader: KnowledgeOverviewReader | None = request.app.state.knowledge_overview
    if reader is None:
        raise ExecutionRejected(503, "KNOWLEDGE_UNAVAILABLE", "Knowledge storage is not ready.")
    try:
        async with asyncio.timeout(5):
            return await reader.read()
    except (TimeoutError, httpx.HTTPError, SQLAlchemyError, ValidationError):
        raise ExecutionRejected(503, "KNOWLEDGE_UNAVAILABLE", "Knowledge overview is unavailable.") from None
