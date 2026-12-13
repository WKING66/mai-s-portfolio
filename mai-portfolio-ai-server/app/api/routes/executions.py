from collections.abc import AsyncIterator
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Path, Query, Response
from fastapi.sse import EventSourceResponse, ServerSentEvent
from pydantic import AwareDatetime

from app.api.dependencies import ExecutionService, require_server
from app.service.execution import Accepted, Snapshot, SubmitExecution

router = APIRouter(prefix="/executions", dependencies=[Depends(require_server)])
ExecutionId = Annotated[int, Path(gt=0, le=9_223_372_036_854_775_807)]


@router.post("", status_code=202, response_model=Accepted)
async def submit(body: SubmitExecution, executions: ExecutionService) -> Snapshot:
    """按 requestId 幂等受理对话执行请求；容量已满返回 429，请求号冲突返回 409，超过受理窗口返回 409。"""
    # FastAPI 根据受理响应模型只输出标识与状态，正文由查询和订阅接口返回。
    return await executions.submit(body)


@router.get("")
async def find(
    request_id: Annotated[UUID, Query(alias="requestId")],
    executions: ExecutionService,
    accept_before: Annotated[AwareDatetime | None, Query(alias="acceptBefore")] = None,
) -> Snapshot:
    """按原请求号反查执行快照；未查到且已过 acceptBefore 时返回受理过期错误，否则返回 404。"""
    return await executions.get_by_request(request_id, accept_before)


@router.get("/{execution_id}")
async def get(execution_id: ExecutionId, executions: ExecutionService) -> Snapshot:
    """按执行编号读取当前持久化快照；不存在返回 404。"""
    return await executions.get(execution_id)


async def load_subscription(
    execution_id: ExecutionId, executions: ExecutionService, response: Response
) -> Snapshot:
    """开流前校验执行存在并设置禁止缓存头，避免 404 被包装成 SSE 响应。"""
    # 开流前确认执行存在并禁止缓存对话正文，查无记录仍返回普通的 404 JSON。
    snapshot = await executions.get(execution_id)
    response.headers["Cache-Control"] = "no-store"
    return snapshot


@router.get("/{execution_id}/events", response_class=EventSourceResponse)
async def events(
    snapshot: Annotated[Snapshot, Depends(load_subscription)],
    executions: ExecutionService,
) -> AsyncIterator[ServerSentEvent]:
    """以 SSE 推送指定执行的快照、公开进度、引用来源、增量正文与终态事件。"""
    async for event, payload in executions.events(snapshot):
        yield ServerSentEvent(event=event, data=payload)


@router.post("/{execution_id}/stop")
async def stop(execution_id: ExecutionId, executions: ExecutionService) -> Snapshot:
    """请求停止指定执行并返回最新快照；已终态的执行幂等返回原快照，不存在返回 404。"""
    return await executions.stop(execution_id)
