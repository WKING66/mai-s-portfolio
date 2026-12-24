"""调用 Java 知识接口，校验同步租约、回执和公开来源授权的响应。"""

import asyncio
from datetime import datetime
from itertools import batched
from typing import Annotated, Literal
from uuid import UUID

import httpx
from pydantic import AwareDatetime, BaseModel, Field

from app.contracts.wire import WireModel

PositiveId = Annotated[int, Field(strict=True, gt=0, le=2**63 - 1)]
DOCUMENT_SOURCE_TYPE = 1
AUTH_TIMEOUT = httpx.Timeout(1.5, connect=1.0)
AUTH_BATCH_SIZE = 50


class SourceVersion(WireModel):
    """标识一个文档的知识版本，变更序号由 Java 分配。"""

    source_type: Annotated[int, Field(strict=True, ge=DOCUMENT_SOURCE_TYPE, le=DOCUMENT_SOURCE_TYPE)]
    source_id: PositiveId
    change_seq: PositiveId

    @property
    def key(self) -> tuple[int, int, int]:
        """返回类型、来源 ID、变更序号组成的键，用于精确匹配候选和授权。"""
        return self.source_type, self.source_id, self.change_seq


class Claim(SourceVersion):
    """Java 授予的单条处理租约，BUILD 附带投影及供本地核验的投影摘要。"""

    queue_id: PositiveId
    action: Annotated[int, Field(strict=True, ge=1, le=3)]
    lease_token: UUID
    lease_until: AwareDatetime
    attempt_count: Annotated[int, Field(strict=True, ge=1)]
    projection_hash: str | None = None
    projection: dict[str, object] | None = None


class Claims(WireModel):
    """单次轮询返回的零或一条租约，以及 Java 提供的下次到期时间。"""

    claims: list[Claim] = Field(max_length=1)
    next_due_at: AwareDatetime | None = None


class Authorization(SourceVersion):
    """Java 对候选版本的授权判断，附当前序号、生效序号与可展示的公开元数据。"""

    authorized: bool = Field(strict=True)
    current_change_seq: PositiveId | None = None
    ready_change_seq: PositiveId | None = None
    title: str | None = None
    slug: str | None = None
    visibility_level: Literal[1, 2, 3] | None = None


class Authorizations(WireModel):
    """批量授权响应，至多包含 50 条来源版本结果。"""

    items: list[Authorization] = Field(max_length=AUTH_BATCH_SIZE)


class Renewed(WireModel):
    """续租成功后返回的新截止时间，包含时区信息。"""

    lease_until: AwareDatetime


class Completed(WireModel):
    """完成回执，标记相同租约结果是否已被 Java 接受。"""

    status: Literal["completed"]
    already_applied: bool = Field(strict=True)


class Failed(WireModel):
    """失败回执，记录已尝试次数及重试调度状态。"""

    status: Literal["retryScheduled", "terminal"]
    attempt_count: Annotated[int, Field(strict=True, ge=1)]
    due_at: datetime | None = None


class RebuildProjection(WireModel):
    """指定当前版本的正式投影及其 Java 端摘要。"""

    projection_hash: str
    projection: dict[str, object]


class _RebuildVersions(BaseModel):
    code: Literal["OK"]
    data: list[SourceVersion]


class _KnowledgeResponse(BaseModel):
    """校验 Java R<T> 的成功码及必需的业务载荷。"""

    code: Literal["OK"]
    data: dict[str, object]


class CatalogBlog(WireModel):
    title: str
    tags: list[str]
    slug: str = ""
    summary: str = ""


class CatalogProject(WireModel):
    title: str
    summary: str


class CatalogProfile(WireModel):
    display_name: str
    headline: str
    tech_stack: list[str]


class SiteCatalog(WireModel):
    """Java 的公开目录契约，含供 AI 服务内部使用的博客路由标识。"""

    blogs: list[CatalogBlog]
    projects: list[CatalogProject]
    profile: CatalogProfile | None


class KnowledgeClient:
    """以 AI 服务令牌访问 Java 知识端点，供同步和 RAG 共用。"""

    def __init__(self, http: httpx.AsyncClient, base_url: str, token: str) -> None:
        """接收调用方管理的异步客户端、Java 根地址和内部服务令牌。"""
        self.http = http
        self.base_url = base_url.rstrip("/") + "/internal/v1/knowledge"
        self.headers = {"Authorization": f"Bearer {token}"}

    async def _post[Payload: WireModel](
        self, path: str, body: dict, timeout: httpx.Timeout, model: type[Payload],
    ) -> Payload:
        """请求知识接口，依次校验 HTTP 状态、R<T> 信封及业务载荷。

        HTTPX 保留传输异常和 HTTP 状态异常，信封或载荷不符合契约时抛出校验异常。
        """
        # HTTPX 的读超时针对两段网络数据之间，外层期限限制慢速响应占用工作器。
        async with asyncio.timeout(timeout.read):
            response = await self.http.post(
                self.base_url + path, json=body, headers=self.headers, timeout=timeout,
            )
        response.raise_for_status()
        envelope = _KnowledgeResponse.model_validate_json(response.content)
        return model.model_validate(envelope.data)

    async def site_catalog(self) -> SiteCatalog:
        """从 Java 的进程内快照读取公开目录，复用知识接口连接。"""
        async with asyncio.timeout(1.5):
            response = await self.http.get(self.base_url + "/site-catalog", headers=self.headers)
            response.raise_for_status()
            return SiteCatalog.model_validate(_KnowledgeResponse.model_validate_json(response.content).data)

    async def rebuild_sources(self) -> list[SourceVersion]:
        """读取所有当前可索引的版本标识，Java HTTP 错误向上抛出。"""
        response = await self.http.get(
            self.base_url + "/rebuild/sources", headers=self.headers, timeout=httpx.Timeout(5, connect=1),
        )
        response.raise_for_status()
        return _RebuildVersions.model_validate_json(response.content).data

    async def rebuild_projection(self, source: SourceVersion) -> RebuildProjection:
        """读取一篇当前文件投影，版本变化时由 Java 拒绝。"""
        response = await self.http.get(
            f"{self.base_url}/rebuild/sources/{source.source_id}", params={"changeSeq": source.change_seq},
            headers=self.headers, timeout=httpx.Timeout(5, connect=1),
        )
        response.raise_for_status()
        return RebuildProjection.model_validate(_KnowledgeResponse.model_validate_json(response.content).data)

    async def claim(self, worker_id: str) -> Claims:
        """以 worker_id 请求至多一条文档租约，并返回 Java 提供的下次到期时间。

        HTTP 错误和响应结构校验错误向上抛出，由轮询循环决定何时重试。
        """
        return await self._post(
            "/sync/claims", {"workerId": worker_id, "limit": 1, "sourceTypes": [DOCUMENT_SOURCE_TYPE]},
            httpx.Timeout(10, connect=1), Claims,
        )

    async def renew(self, claim: Claim) -> datetime:
        """以原租约的队列 ID、来源版本和令牌续租，返回 Java 确认的新截止时间。

        租约失效的 409、其他 HTTP 错误及响应校验错误交由心跳处理。
        """
        body = {
            "sourceType": claim.source_type, "sourceId": claim.source_id,
            "changeSeq": claim.change_seq, "leaseToken": str(claim.lease_token),
        }
        response = await self._post(
            f"/sync/claims/{claim.queue_id}/renew", body, httpx.Timeout(5, connect=1), Renewed,
        )
        return response.lease_until

    async def update(
        self, claim: Claim, operation: Literal["renew", "complete", "fail"], **fields: int | bool,
    ) -> None:
        """使用 claim 的版本和租约令牌提交指定动作并校验响应，无返回载荷。

        fields 须符合动作契约，例如完成时给出切块数，失败时给出分类和永久失败标记。
        HTTP 错误及响应校验错误向上抛出。
        """
        body = {
            "sourceType": claim.source_type, "sourceId": claim.source_id,
            "changeSeq": claim.change_seq, "leaseToken": str(claim.lease_token), **fields,
        }
        model = {"renew": Renewed, "complete": Completed, "fail": Failed}[operation]
        await self._post(
            f"/sync/claims/{claim.queue_id}/{operation}", body, httpx.Timeout(5, connect=1), model,
        )

    async def validate(self, items: list[SourceVersion]) -> list[Authorization]:
        """批量复核候选来源版本，返回 Java 提供的授权结果。

        去重后按接口上限分批发送。连接建立失败重试一次，总时限为 3.5 秒。
        超时、HTTP 错误和响应校验错误向上抛出，调用方据此丢弃本轮候选。
        """
        unique = {item.key: item for item in items}
        decisions = []
        async with asyncio.timeout(3.5):
            for batch in batched(unique.values(), AUTH_BATCH_SIZE):
                body = {"items": [item.model_dump(mode="json") for item in batch]}
                try:
                    response = await self._post("/auth/validate", body, AUTH_TIMEOUT, Authorizations)
                except (httpx.ConnectError, httpx.ConnectTimeout):
                    response = await self._post("/auth/validate", body, AUTH_TIMEOUT, Authorizations)
                decisions.extend(response.items)
        return decisions
