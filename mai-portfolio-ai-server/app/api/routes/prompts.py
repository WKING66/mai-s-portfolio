from typing import Annotated

from fastapi import APIRouter, Path

from app.api.dependencies import DatabaseSessions
from app.service.prompt_catalog import (
    ActivateVersion,
    PromptConfig,
    PromptsView,
    PromptVersion,
    PublishVersion,
    VersionsView,
    activate_version,
    list_prompts,
    list_versions,
    publish_version,
)
from app.storage.database import read_session, short_transaction

router = APIRouter()
PromptId = Annotated[int, Path(gt=0)]


@router.get("/prompts")
async def prompts(sessions: DatabaseSessions) -> PromptsView:
    """列出全部 Prompt 模板及其当前活跃版本摘要。"""
    async with read_session(sessions, "prompts") as session:
        return await list_prompts(session)


@router.get("/prompts/{prompt_id}/versions")
async def versions(prompt_id: PromptId, sessions: DatabaseSessions) -> VersionsView:
    """列出指定 Prompt 的全部历史发布版本；Prompt 不存在返回 404。"""
    async with read_session(sessions, "versions") as session:
        return await list_versions(session, prompt_id)


@router.post("/prompts/{prompt_id}/versions", status_code=201)
async def publish(prompt_id: PromptId, body: PublishVersion, sessions: DatabaseSessions) -> PromptVersion:
    """发布指定 Prompt 的新不可变版本并立即更新生效版本指针；版本冲突返回 409，目标不存在返回 404。"""
    # 提交成功后 FastAPI 才序列化响应，保留本次保存的字段供页面更新版本列表。
    async with short_transaction(sessions, "publish") as session:
        return await publish_version(session, prompt_id, body)


@router.put("/prompts/{prompt_id}/active-version")
async def activate(prompt_id: PromptId, body: ActivateVersion, sessions: DatabaseSessions) -> PromptConfig:
    """按目标版本 ID（version_id）切换指定 Prompt 的生效版本，并校验 expectedActiveVersionId（冲突返回 409，不存在返回 404）。"""
    async with short_transaction(sessions, "activate") as session:
        return await activate_version(session, prompt_id, body)
