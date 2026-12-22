from collections.abc import AsyncGenerator, Awaitable, Callable
from typing import Any

from httpx import AsyncClient
from langchain_core.messages import AIMessageChunk, BaseMessage
from langchain_core.messages.ai import UsageMetadata
from pydantic import ValidationError

from app.chat_timing import ChatTiming
from app.contracts.execution_diagnostics import ExecutionDiagnostics
from app.contracts.wire import ExecutionRejected
from app.gateway.public import (
    AttemptHooks,
    Candidate,
    EmbeddingParameters,
    EmbeddingProtocolError,
    EmbeddingUnavailable,
)
from app.gateway.public import ModelRouting as GatewayRouting
from app.knowledge.embedding import (
    LEGACY_PREPROCESS_VERSION,
    EmbeddingResult,
    EmbeddingSpace,
    InvalidEmbedding,
)
from app.provider.model_routing import STREAM_IDLE_SECONDS
from app.provider.model_routing import ModelRouting as ChatRouting


class _EmbeddingHooks(AttemptHooks):
    def __init__(self, before_dispatch: Callable[[], Awaitable[None]]) -> None:
        self._before_dispatch = before_dispatch

    async def before_dispatch(self) -> None:
        await self._before_dispatch()


class ModelRouting:
    """站点模型入口，连接知识空间、聊天诊断与同一份网关路由状态。"""

    def __init__(self, http: AsyncClient, *, stream_idle_seconds: float = STREAM_IDLE_SECONDS) -> None:
        self._gateway = GatewayRouting(http)
        self._chat = ChatRouting(http, self._gateway, stream_idle_seconds=stream_idle_seconds)

    def available(self, candidates: list[Candidate]) -> list[Candidate]:
        return self._gateway.available(candidates)

    def stream_chat(
        self, candidates: list[Candidate], messages: list[BaseMessage],
        report_usage: Callable[[UsageMetadata | None], None] | None = None,
        *,
        on_thinking: Callable[[], None] | None = None,
        timing: ChatTiming | None = None,
        diagnostics: ExecutionDiagnostics | None = None,
        enable_think: bool | None = None,
        max_output_tokens: int | None = None,
        tool: dict[str, Any] | None = None,
        tools: list[dict[str, Any]] | None = None,
        fold_deepseek_history: bool = False,
    ) -> AsyncGenerator[AIMessageChunk]:
        # 直接交还聊天生成器，让调用方的 aclose 仍关闭实际读取上游的那一层。
        return self._chat.stream_chat(
            candidates, messages, report_usage, on_thinking=on_thinking, timing=timing, diagnostics=diagnostics,
            enable_think=enable_think, max_output_tokens=max_output_tokens, tool=tool, tools=tools,
            fold_deepseek_history=fold_deepseek_history,
        )

    @staticmethod
    def embedding_space(candidate: Candidate, preprocess_version: str = LEGACY_PREPROCESS_VERSION) -> EmbeddingSpace:
        try:
            parameters = EmbeddingParameters.model_validate(candidate.config)
        except ValidationError:
            raise InvalidEmbedding("Invalid embedding parameters.") from None
        if parameters.dimensions is None or parameters.dimensions > 16_000:
            raise InvalidEmbedding("Embedding dimensions must be configured within pgvector limits.")
        # 模型目录修订绑定部署和版本，凭据轮换不改变向量空间。
        return EmbeddingSpace(
            candidate.model_id, candidate.model_revision, parameters.dimensions,
            candidate.base_url.rstrip("/"), candidate.model_key, preprocess_version=preprocess_version,
        )

    def embedding_options(
        self, candidates: list[Candidate], preprocess_version: str = LEGACY_PREPROCESS_VERSION,
    ) -> list[tuple[Candidate, EmbeddingSpace]]:
        available = self.available(candidates)
        options = []
        for candidate in available:
            try:
                options.append((candidate, self.embedding_space(candidate, preprocess_version)))
            except InvalidEmbedding:
                continue
        if available and not options:
            raise InvalidEmbedding("No available embedding space has configured dimensions.")
        return options

    async def embed(
        self, candidates: list[Candidate], text: str, *, before_dispatch: Callable[[], Awaitable[None]] | None = None,
        preprocess_version: str = LEGACY_PREPROCESS_VERSION,
    ) -> EmbeddingResult:
        return (await self.embed_batch(
            candidates, [text], before_dispatch=before_dispatch, preprocess_version=preprocess_version,
        ))[0]

    async def embed_batch(
        self, candidates: list[Candidate], texts: list[str], *,
        before_dispatch: Callable[[], Awaitable[None]] | None = None,
        preprocess_version: str = LEGACY_PREPROCESS_VERSION,
    ) -> list[EmbeddingResult]:
        """按可用知识空间生成向量，协议错误或无效向量立即失败，候选耗尽时返回 503。"""
        options = self.embedding_options(candidates, preprocess_version)
        spaces = {candidate.revision_key: space for candidate, space in options}
        try:
            response = await self._gateway.embed_batch(
                [(candidate, space.dimensions) for candidate, space in options], texts,
                hooks=_EmbeddingHooks(before_dispatch) if before_dispatch is not None else None,
            )
        except EmbeddingProtocolError as error:
            raise InvalidEmbedding(str(error)) from None
        except EmbeddingUnavailable:
            raise ExecutionRejected(503, "EMBEDDING_UNAVAILABLE", "向量服务暂不可用。") from None
        # 整批必须可写入同一空间才确认成功，避免坏向量清掉请求在途期间写入的冷却。
        space = spaces[response.candidate.revision_key]
        results = [EmbeddingResult(space.vector(vector), space) for vector in response.vectors]
        self._gateway.mark_success(response.candidate)
        return results
