"""为 Java 管理端和内部运维提供知识空间接口。"""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Literal

import httpx
from fastapi import APIRouter, Depends, Request
from pydantic import Field, ValidationError
from sqlalchemy.exc import SQLAlchemyError

from app.api.dependencies import require_server
from app.contracts.wire import ExecutionRejected, WireModel
from app.knowledge.embedding import STRUCTURED_PREPROCESS_VERSION, InvalidEmbedding
from app.knowledge.maintenance import KnowledgeMaintenance
from app.knowledge.overview import (
    KnowledgeOverviewReader,
    SpaceConfiguration,
    SpaceOverview,
)
from app.knowledge.projection import KnowledgeValidationError
from app.knowledge.store import StaleSequenceError


async def reject_browser_origin(request: Request) -> None:
    """内部运维仅接受服务间调用。"""
    if any(request.headers.getlist("origin")):
        raise ExecutionRejected(403, "FORBIDDEN", "Browser origins are not allowed on knowledge endpoints.")


router = APIRouter(prefix="/knowledge", dependencies=[Depends(require_server), Depends(reject_browser_origin)])


class RebuildRequest(WireModel):
    preprocess_version: Literal["knowledge-text-v1", "knowledge-text-v2"] = STRUCTURED_PREPROCESS_VERSION


class SpaceRequest(WireModel):
    space_key: str = Field(pattern=r"^[a-fA-F0-9]{64}$")


class RebuildResult(WireModel):
    space: SpaceConfiguration
    documents: int


@asynccontextmanager
async def _maintenance(request: Request) -> AsyncIterator[KnowledgeMaintenance]:
    service: KnowledgeMaintenance | None = request.app.state.knowledge_maintenance
    if service is None:
        raise ExecutionRejected(503, "KNOWLEDGE_UNAVAILABLE", "Knowledge maintenance is not ready.")
    try:
        yield service
    except httpx.HTTPStatusError as error:
        if error.response.status_code in {404, 409}:
            raise ExecutionRejected(409, "KNOWLEDGE_SOURCE_CHANGED", "Recheck the Java knowledge sources.") from None
        raise ExecutionRejected(503, "KNOWLEDGE_UNAVAILABLE", "Knowledge sources are unavailable.") from None
    except (KnowledgeValidationError, StaleSequenceError):
        raise ExecutionRejected(409, "KNOWLEDGE_SOURCE_CHANGED", "Recheck the Java knowledge sources.") from None
    except (httpx.HTTPError, SQLAlchemyError, ValidationError, InvalidEmbedding):
        raise ExecutionRejected(503, "KNOWLEDGE_UNAVAILABLE", "Knowledge maintenance is unavailable.") from None


@router.post("/rebuild")
async def rebuild(request: Request, body: RebuildRequest) -> RebuildResult:
    """同步重建离线空间，逐篇提交已校验投影，可用相同参数重跑。"""
    async with _maintenance(request) as service:
        space, documents = await service.rebuild(body.preprocess_version)
    return RebuildResult(space=SpaceConfiguration.from_space(space), documents=documents)


@router.post("/cutover")
async def cutover(request: Request, body: SpaceRequest) -> SpaceConfiguration:
    """验证目标空间已覆盖当前可索引文档并原子切换。"""
    async with _maintenance(request) as service:
        space = await service.cutover(bytes.fromhex(body.space_key))
    return SpaceConfiguration.from_space(space)


@router.post("/purge-space")
async def purge_space(request: Request, body: SpaceRequest) -> dict[str, int]:
    """按批清理离线空间，拒绝清理当前线上空间。"""
    async with _maintenance(request) as service:
        deleted = await service.purge(bytes.fromhex(body.space_key))
    return {"deletedChunks": deleted}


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
