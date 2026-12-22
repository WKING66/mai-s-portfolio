from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import aclosing
from dataclasses import replace
from typing import Any, Literal, cast

from httpx import AsyncClient
from langchain_core.messages import AIMessageChunk, BaseMessage
from langchain_core.messages.ai import UsageMetadata
from pydantic import ValidationError

from app.chat_timing import ChatTiming, ModelAttemptTiming
from app.contracts.execution_diagnostics import ExecutionDiagnostics, FinishReason
from app.contracts.wire import ExecutionRejected, StreamDeadlineExceeded
from app.gateway.public import (
    AttemptHooks,
    AttemptMilestone,
    AttemptOutcome,
    AttemptSummary,
    Candidate,
    ChatError,
    ChatFailure,
    ChatReason,
    ChatRequest,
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
from app.workflow.chat_context import prepare_chat_candidates

STREAM_IDLE_SECONDS = 30
_FINISH = {
    ChatReason.COMPLETED: FinishReason.COMPLETED,
    ChatReason.FIRST_CHUNK_TIMEOUT: FinishReason.FIRST_CHUNK_TIMEOUT,
    ChatReason.EMPTY_BODY: FinishReason.EMPTY_BODY,
    ChatReason.STREAM_INTERRUPTED: FinishReason.STREAM_INTERRUPTED,
    ChatReason.UPSTREAM_REJECTED: FinishReason.UPSTREAM_REJECTED,
    ChatReason.CAPACITY_LIMIT: FinishReason.CAPACITY_LIMIT,
    ChatReason.CONTEXT_LIMIT: FinishReason.CONTEXT_LIMIT,
    ChatReason.OUTPUT_LIMIT: FinishReason.OUTPUT_LIMIT,
    ChatReason.UNAVAILABLE: FinishReason.UNAVAILABLE,
    ChatReason.INTERNAL_ERROR: FinishReason.INTERNAL_ERROR,
}


class UpstreamStreamError(Exception):
    """供应商流内错误，执行层单独保存失败终态。"""


def _site_error(failure: ChatFailure) -> Exception:
    if failure == ChatFailure.UPSTREAM_STREAM:
        return UpstreamStreamError()
    if failure == ChatFailure.IDLE:
        return StreamDeadlineExceeded("idle")
    if failure == ChatFailure.INTERRUPTED:
        return ExecutionRejected(503, "MODEL_STREAM_INTERRUPTED", "模型输出已中断。")
    if failure == ChatFailure.TOOLS:
        return ExecutionRejected(503, "MODEL_TOOLS_UNAVAILABLE", "当前模型组合暂不支持站内检索。")
    return ExecutionRejected(503, "MODEL_UNAVAILABLE", "模型服务暂不可用。")


def _timing_summary(summary: AttemptSummary) -> AttemptSummary:
    if summary.outcome == AttemptOutcome.IDLE:
        return replace(summary, error_type=StreamDeadlineExceeded.__name__)
    return summary


class _ChatHooks(AttemptHooks):
    """一次调用独享诊断与计时。重试重置尝试计时，同一候选只通知一次思考。"""

    def __init__(
        self, diagnostics: ExecutionDiagnostics, timing: ChatTiming | None,
        report: Callable[[UsageMetadata | None], None] | None, thinking: Callable[[], None] | None,
    ) -> None:
        self.diagnostics = diagnostics
        self.timing = timing
        self.report = report
        self.thinking = thinking
        self.notified = False
        self.probe: ModelAttemptTiming | None = None
        self.pending = False
        self.reason = FinishReason.UNAVAILABLE

    async def before_dispatch(self) -> None:
        await self.diagnostics.wait_for_dispatch()

    def on_attempt_start(self, candidate: Candidate, attempt_number: int) -> None:
        self.diagnostics.start(candidate.model_id, candidate.model_revision)
        if attempt_number == 1:
            self.notified = False
        if self.timing is not None:
            self.probe = ModelAttemptTiming(self.timing, candidate.model_id, attempt_number)

    def on_milestone(self, milestone: AttemptMilestone) -> None:
        if self.probe is not None:
            self.probe.observe(milestone)
        if milestone == AttemptMilestone.THINKING and not self.notified and self.thinking is not None:
            self.notified = True
            self.thinking()
        if milestone in (AttemptMilestone.CHUNK, AttemptMilestone.VISIBLE_TEXT):
            self.diagnostics.observe(milestone == AttemptMilestone.VISIBLE_TEXT)

    def on_attempt_end(self, summary: AttemptSummary) -> None:
        if self.probe is not None:
            self.probe.record_result(_timing_summary(summary))
        # 普通取消与关闭交由外层裁决，只有总预算真正耗尽才补记未知用量。
        expired = summary.outcome == AttemptOutcome.CANCELLED and self.diagnostics.stream_expired()
        if (summary.report_usage or expired) and self.report is not None:
            self.report(summary.usage)
        self.pending = summary.pending_short_answer
        if self.pending:
            return
        if expired:
            self.complete(FinishReason.STREAM_INTERRUPTED)
        elif summary.reason is not None:
            self.reason = _FINISH[summary.reason]
            self.diagnostics.end(self.reason, cast(Literal[0, 1, 2], int(summary.next_action)))
            if not summary.next_action:
                self.diagnostics.finish_reason = self.reason
        self.finish_timing()

    def complete(self, reason: FinishReason) -> None:
        self.diagnostics.end(reason)
        self.diagnostics.finish_reason = reason

    def finish_timing(self) -> None:
        if self.probe is not None:
            self.probe.log_finished()
            self.probe = None


class _EmbeddingHooks(AttemptHooks):
    def __init__(self, before_dispatch: Callable[[], Awaitable[None]]) -> None:
        self._before_dispatch = before_dispatch

    async def before_dispatch(self) -> None:
        await self._before_dispatch()


class ModelRouting:
    """站点模型入口，连接知识空间、聊天诊断与同一份网关路由状态。"""

    def __init__(self, http: AsyncClient, *, stream_idle_seconds: float = STREAM_IDLE_SECONDS) -> None:
        self._gateway = GatewayRouting(http)
        self._idle_seconds = stream_idle_seconds

    def available(self, candidates: list[Candidate]) -> list[Candidate]:
        return self._gateway.available(candidates)

    async def stream_chat(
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
        """每拍独立裁剪候选，区分上下文超限与冷却耗尽，逐层关闭上游。"""
        active = list(tools) if tools else ([tool] if tool is not None else None)
        diagnostics = diagnostics or ExecutionDiagnostics()
        available = self.available(candidates)
        if timing is not None:
            timing.log_candidates([c.model_id for c in candidates], [c.model_id for c in available])
        plans = prepare_chat_candidates(
            available, messages, max_output_tokens, active is not None or fold_deepseek_history, enable_think,
        )
        if available and not plans:
            diagnostics.finish_reason = FinishReason.CONTEXT_LIMIT
            raise _site_error(ChatFailure.UNAVAILABLE)
        hooks = _ChatHooks(diagnostics, timing, report_usage, on_thinking)
        request = ChatRequest(plans, active, self._idle_seconds)
        try:
            async with aclosing(self._gateway.stream_chat(request, hooks=hooks)) as chunks:
                async for chunk in chunks:
                    yield chunk
            if hooks.pending:
                hooks.complete(FinishReason.COMPLETED)
        except ChatError as error:
            diagnostics.finish_reason = hooks.reason
            raise _site_error(error.failure) from error.__cause__
        finally:
            hooks.finish_timing()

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
