import asyncio
import logging
from collections.abc import AsyncGenerator
from contextlib import aclosing
from dataclasses import dataclass, field
from time import monotonic
from typing import Any, cast

from httpx import AsyncClient, ConnectError, ConnectTimeout
from langchain_core.messages import AIMessageChunk
from langchain_core.messages.ai import UsageMetadata
from openai import (
    APIConnectionError,
    APIError,
    APIStatusError,
    AsyncOpenAI,
    BadRequestError,
    RateLimitError,
)
from openai.types import CreateEmbeddingResponse, Embedding
from tenacity import AsyncRetrying, retry_if_exception, stop_after_attempt

from .contracts import (
    MODEL_RESPONSE_TIMEOUT,
    AttemptHooks,
    AttemptMilestone,
    AttemptOutcome,
    AttemptSummary,
    Candidate,
    CandidatePlan,
    ChatError,
    ChatFailure,
    ChatReason,
    ChatRequest,
    EmbeddingBatchResponse,
    EmbeddingProtocolError,
    EmbeddingUnavailable,
    NextAction,
)
from .openai_compat import (
    SAFE_PROVIDER_CODES,
    ChatOpenAIWithThinkingProgress,
    bare_stream_error,
    chat_model,
    extract_cached_tokens,
    merge_observed_cache,
    rejects_chat_tools,
    safe_error_fields,
    uncertain_usage,
    upstream_finish_reason,
)

logger = logging.getLogger(__name__)
SAFE_EMBEDDING_ERROR_CODES = SAFE_PROVIDER_CODES | {"invalid_request_error", "invalid_value"}
MODEL_FAILURE_COOLDOWN = 60
MODEL_FREE_QUOTA_COOLDOWN = 300
MAX_ATTEMPTS = 4


def can_retry(error: BaseException) -> bool:
    # 连接建立失败没有发出请求。收到限流拒绝也可重试，等待回包超时则可能已在生成。
    return isinstance(error, RateLimitError) or (
        isinstance(error, APIConnectionError)
        and isinstance(error.__cause__, (ConnectError, ConnectTimeout))
    )


class _EmbeddingRequestFailed(Exception):
    """标记可参与候选降级的 SDK 错误，避免派发门控异常被当成供应商失败。"""

    def __init__(self, error: TimeoutError | APIConnectionError | APIStatusError) -> None:
        super().__init__()
        self.error = error
        self.retryable = can_retry(error)


def _retry_embedding(error: BaseException) -> bool:
    return isinstance(error, _EmbeddingRequestFailed) and error.retryable


def _safe_embedding_code(error: APIStatusError) -> str | None:
    code = error.code
    return code if isinstance(code, str) and code in SAFE_EMBEDDING_ERROR_CODES else None


def _ordered_vectors(response: CreateEmbeddingResponse, model: str, count: int) -> list[list[float]]:
    if getattr(response, "model", None) != model:
        raise EmbeddingProtocolError("Embedding response model does not match the deployment.")
    # 上游可乱序返回，但每条输入必须恰有一个对应索引，否则向量可能写入错误的文档。
    data: list[Embedding] | None = getattr(response, "data", None)
    if not isinstance(data, list) or any(type(getattr(item, "index", None)) is not int for item in data):
        raise EmbeddingProtocolError("Embedding response indexes do not match the batch.")
    indexed = sorted(data, key=lambda item: item.index)
    if [item.index for item in indexed] != list(range(count)):
        raise EmbeddingProtocolError("Embedding response indexes do not match the batch.")
    if any(not isinstance(getattr(item, "embedding", None), list) for item in indexed):
        raise EmbeddingProtocolError("Embedding response is missing a vector.")
    return [item.embedding for item in indexed]


async def _request_embedding(
    model: AsyncOpenAI, candidate: Candidate, dimensions: int, texts: list[str],
) -> EmbeddingBatchResponse:
    try:
        async with asyncio.timeout(MODEL_RESPONSE_TIMEOUT):
            response = await model.embeddings.create(
                model=candidate.model_key, input=texts, dimensions=dimensions, encoding_format="float",
            )
    except (TimeoutError, APIConnectionError, APIStatusError) as error:
        raise _EmbeddingRequestFailed(error) from error
    return EmbeddingBatchResponse(candidate, _ordered_vectors(response, candidate.model_key, len(texts)))


def _failed_attempt(error: BaseException, attempt_number: int, after_candidate: NextAction) -> AttemptSummary:
    if isinstance(error, _EmbeddingRequestFailed):
        next_action = NextAction.RETRY if error.retryable and attempt_number < MAX_ATTEMPTS else after_candidate
        upstream = error.error
        if isinstance(upstream, APIStatusError):
            return AttemptSummary(
                AttemptOutcome.FAILED, next_action, type(upstream).__name__, upstream.status_code,
                _safe_embedding_code(upstream),
            )
        error = upstream
    else:
        next_action = NextAction.STOP
    outcome = AttemptOutcome.CANCELLED if isinstance(error, asyncio.CancelledError) else AttemptOutcome.FAILED
    return AttemptSummary(outcome, next_action, type(error).__name__)


DIRECT_ANSWER_PREFIX = 30


async def _first_chat_chunk(stream: AsyncGenerator[AIMessageChunk]) -> AIMessageChunk | None:
    async with asyncio.timeout(MODEL_RESPONSE_TIMEOUT):
        try:
            return await anext(stream, None)
        except ValueError as error:
            # LangChain 把首块前的正常 EOF 包装为此异常。
            if str(error) != "No generation chunks were returned":
                raise
            return None


@dataclass(slots=True)
class _ChatAttempt:
    tools_enabled: bool
    after_candidate: NextAction
    next_action: NextAction = NextAction.STOP
    tool_rejected: bool = False
    completed: bool = False
    usage: UsageMetadata | None = None
    observed_cached: int | None = None
    finish_signal: ChatReason | None = None
    emitted: bool = False
    prefix: list[str] = field(default_factory=list)
    saw_tool: bool = False
    tool_call: AIMessageChunk | None = None

    def _observe_metadata(self, usage: UsageMetadata | None, upstream_reason: object) -> None:
        if usage is not None:
            self.usage = usage
            cached = extract_cached_tokens(self.usage)
            if cached is not None:
                self.observed_cached = cached
        if upstream_reason == "length":
            self.finish_signal = ChatReason.OUTPUT_LIMIT
        elif upstream_reason == "content_filter":
            self.finish_signal = ChatReason.UPSTREAM_REJECTED

    def feed(
        self, chunk: AIMessageChunk, hooks: AttemptHooks,
    ) -> AIMessageChunk | None:
        """消化单个上游增量块，区分工具调用、首段正文缓冲与后续直通输出。"""
        content = chunk.text
        visible = bool(content.strip())
        hooks.on_milestone(AttemptMilestone.CHUNK)
        if visible:
            hooks.on_milestone(AttemptMilestone.VISIBLE_TEXT)
        upstream_reason = chunk.response_metadata.get("finish_reason")
        self._observe_metadata(chunk.usage_metadata, upstream_reason)

        if self.tools_enabled and (chunk.tool_call_chunks or upstream_reason == "tool_calls"):
            return self._tool_fragment(chunk, content)
        if self.emitted:
            return chunk
        if self.saw_tool or not content:
            return None
        self.prefix.append(content)
        if not visible or (self.tools_enabled and len("".join(self.prefix).strip()) < DIRECT_ANSWER_PREFIX):
            return None
        self.emitted = True
        answer = chunk.model_copy(update={"content": "".join(self.prefix)})
        self.prefix.clear()
        return answer

    def short_answer_at_eof(self) -> AIMessageChunk | None:
        """流正常结束时释放短于分流阈值的缓冲正文；已吐字或存在异常终止信号时返回 None。"""
        # 只有正常结束才释放未达分流阈值的正文，保留原始空白。
        if self.emitted or self.finish_signal is not None:
            return None
        buffered = "".join(self.prefix)
        if not buffered.strip():
            return None
        self.emitted = True
        return AIMessageChunk(content=buffered)


    def _tool_fragment(self, chunk: AIMessageChunk, content: str) -> AIMessageChunk | None:
        # 正文一旦发出就不能切换到工具，只保留迟到工具帧中的文本。
        if self.emitted:
            return AIMessageChunk(content=content) if content else None
        self.saw_tool = True
        self.prefix.clear()
        if chunk.tool_call_chunks:
            fragment = AIMessageChunk(content="", tool_call_chunks=chunk.tool_call_chunks)
            self.tool_call = fragment if self.tool_call is None else self.tool_call + fragment
        return None

    def summary(
        self, outcome: AttemptOutcome, reason: ChatReason | None, *, report: bool = False,
        error: BaseException | None = None, pending: bool = False,
    ) -> AttemptSummary:
        fields = safe_error_fields(error) if error is not None else (None, None, None)
        return AttemptSummary(
            outcome, self.next_action, *fields, reason=reason,
            usage=merge_observed_cache(self.usage, self.observed_cached),
            observed_cached=self.observed_cached, report_usage=report, pending_short_answer=pending,
        )

    def decide_error(self, error: TimeoutError | APIError, number: int) -> AttemptSummary:
        # 已发出的正文不可拼接备用答案。拒答与长度等明确的终止信号优先于网络分类。
        reason = self.finish_signal or upstream_finish_reason(error)
        retryable = can_retry(error)
        if self.emitted:
            if reason in (ChatReason.FIRST_CHUNK_TIMEOUT, ChatReason.UNAVAILABLE):
                reason = ChatReason.STREAM_INTERRUPTED
        elif self.tools_enabled and rejects_chat_tools(error):
            self.tool_rejected = True
            self.next_action = self.after_candidate
        elif number < MAX_ATTEMPTS and retryable:
            self.next_action = NextAction.RETRY
        else:
            self.next_action = self.after_candidate
        return self.summary(
            AttemptOutcome.FAILED, reason, error=error,
            report=self.usage is not None or uncertain_usage(error, retryable),
        )

    def finish(self, hooks: AttemptHooks) -> AIMessageChunk | None:
        # 工具帧即结果，短答则只先交付账单，待调用方继续读取才确认成功。
        if self.saw_tool and self.finish_signal != ChatReason.UPSTREAM_REJECTED:
            self.completed = True
            hooks.on_attempt_end(self.summary(AttemptOutcome.SUCCEEDED, ChatReason.COMPLETED, report=True))
            return (self.tool_call or AIMessageChunk(content="")).model_copy(
                update={"response_metadata": {"finish_reason": "tool_calls"}},
            )
        short = self.short_answer_at_eof()
        reason = self.finish_signal or (ChatReason.COMPLETED if self.emitted else ChatReason.EMPTY_BODY)
        self.completed = reason == ChatReason.COMPLETED
        if not self.emitted:
            self.next_action = self.after_candidate
        outcome = AttemptOutcome.SUCCEEDED if self.completed else AttemptOutcome.FAILED
        hooks.on_attempt_end(self.summary(outcome, reason, report=True, pending=short is not None))
        if self.emitted and not self.completed:
            raise ChatError(ChatFailure.INTERRUPTED)
        return short


class StreamIdleTimeout(Exception):
    pass


class ModelRouting:
    def __init__(self, http: AsyncClient) -> None:
        self._http = http
        self._retry_at: dict[tuple[int, int, int], float] = {}

    def available(self, candidates: list[Candidate]) -> list[Candidate]:
        now = monotonic()
        self._retry_at = {key: at for key, at in self._retry_at.items() if at > now}
        return [candidate for candidate in candidates if candidate.revision_key not in self._retry_at]

    def cool_down(self, candidate: Candidate, error: BaseException) -> None:
        # 免费额度耗尽明确属于当前模型。其余供应商错误也先按当前候选隔离。
        delay = MODEL_FAILURE_COOLDOWN
        if isinstance(error, APIStatusError) and error.code == "AllocationQuota.FreeTierOnly":
            delay = MODEL_FREE_QUOTA_COOLDOWN
        self._retry_at[candidate.revision_key] = monotonic() + delay

    def mark_success(self, candidate: Candidate) -> None:
        """在调用方确认结果可用后清除同修订冷却，包括请求在途期间新写入的冷却。"""
        self._retry_at.pop(candidate.revision_key, None)

    async def _embed_candidate(
        self, candidate: Candidate, dimensions: int, texts: list[str], hooks: AttemptHooks, after_candidate: NextAction,
    ) -> EmbeddingBatchResponse:
        model = AsyncOpenAI(
            base_url=candidate.base_url,
            api_key=candidate.api_key.get_secret_value(),
            max_retries=0,
            # OpenAI SDK 的类型标注仅包含 httpx2，运行时兼容现有的 httpx 连接池。
            http_client=cast(Any, self._http),
        )
        async for attempt in AsyncRetrying(
            retry=retry_if_exception(_retry_embedding), stop=stop_after_attempt(MAX_ATTEMPTS), reraise=True,
        ):
            # 每次真实派发前重新确认业务状态。门控失败或取消时没有已开始的尝试。
            await hooks.before_dispatch()
            number = attempt.retry_state.attempt_number
            hooks.on_attempt_start(candidate, number)
            with attempt:
                try:
                    response = await _request_embedding(model, candidate, dimensions, texts)
                except BaseException as error:
                    hooks.on_attempt_end(_failed_attempt(error, number, after_candidate))
                    raise
                hooks.on_attempt_end(AttemptSummary(AttemptOutcome.SUCCEEDED))
                return response
        raise AssertionError("Embedding retry loop ended without a response or exception.")

    async def embed_batch(
        self, options: list[tuple[Candidate, int]], texts: list[str], *, hooks: AttemptHooks | None = None,
    ) -> EmbeddingBatchResponse:
        """按调用方给定的可用候选与维度派发，返回索引已对齐的原始向量。"""
        hooks = hooks if hooks is not None else AttemptHooks()
        for index, (candidate, dimensions) in enumerate(options):
            after_candidate = NextAction.FALLBACK if index + 1 < len(options) else NextAction.STOP
            try:
                return await self._embed_candidate(candidate, dimensions, texts, hooks, after_candidate)
            except _EmbeddingRequestFailed as failure:
                self._record_embedding_failure(candidate, failure.error, len(texts))
        raise EmbeddingUnavailable

    def _record_embedding_failure(
        self, candidate: Candidate, error: TimeoutError | APIConnectionError | APIStatusError, batch_size: int,
    ) -> None:
        if isinstance(error, BadRequestError):
            # 输入或参数被拒绝时切备用，保留该模型接收其他请求的能力。
            logger.warning(
                "embedding_bad_request model_id=%s status=%s code=%s batch_size=%s",
                candidate.model_id, error.status_code, _safe_embedding_code(error), batch_size,
            )
            return
        self.cool_down(candidate, error)

    async def next_chat_chunk(
        self, stream: AsyncGenerator[AIMessageChunk], model: ChatOpenAIWithThinkingProgress, idle_seconds: float,
    ) -> AIMessageChunk | None:
        loop = asyncio.get_running_loop()
        budget = asyncio.timeout(idle_seconds)
        # SDK 可能过滤思考帧及空增量。只有真实供应商帧能延后空闲时钟，浏览器 SSE 与此无关。
        model.track_provider_frame(lambda: budget.reschedule(loop.time() + idle_seconds))
        try:
            async with budget:
                return await anext(stream, None)
        except TimeoutError:
            if budget.expired():
                raise StreamIdleTimeout from None
            raise
        finally:
            model.track_provider_frame(None)

    async def read_chat_attempt(
        self, stream: AsyncGenerator[AIMessageChunk], model: ChatOpenAIWithThinkingProgress, idle_seconds: float,
        attempt: _ChatAttempt, hooks: AttemptHooks,
    ) -> AsyncGenerator[AIMessageChunk]:
        async with aclosing(stream):
            chunk = await _first_chat_chunk(stream)
            while chunk is not None:
                output = attempt.feed(chunk, hooks)
                if output is not None:
                    yield output
                chunk = await self.next_chat_chunk(stream, model, idle_seconds)

    def _upstream_failure(
        self, attempt: _ChatAttempt, candidate: Candidate, hooks: AttemptHooks,
        number: int, error: TimeoutError | APIError, refused: bool,
    ) -> None:
        if refused:
            attempt.finish_signal = ChatReason.UPSTREAM_REJECTED
        hooks.on_attempt_end(attempt.decide_error(error, number))
        if attempt.tool_rejected or attempt.next_action == NextAction.RETRY:
            return
        self.cool_down(candidate, error)
        if attempt.emitted:
            raise ChatError(ChatFailure.INTERRUPTED) from error
        if bare_stream_error(error) and attempt.next_action == NextAction.STOP:
            raise ChatError(ChatFailure.UPSTREAM_STREAM) from None

    async def _run_chat(
        self, request: ChatRequest, plan: CandidatePlan, model: ChatOpenAIWithThinkingProgress,
        attempt: _ChatAttempt, hooks: AttemptHooks, number: int,
    ) -> AsyncGenerator[AIMessageChunk]:
        """只在读取阶段分类异常，EOF 结算后的关闭不能触发第二份摘要。"""
        try:
            options = {"tools": request.tools, "tool_choice": "auto"} if request.tools else {}
            stream = cast(AsyncGenerator[AIMessageChunk], model.astream(
                plan.messages, max_completion_tokens=plan.max_output_tokens, stream_usage=True, **options,
            ))
            async with aclosing(self.read_chat_attempt(stream, model, request.idle_seconds, attempt, hooks)) as chunks:
                async for chunk in chunks:
                    yield chunk
        except StreamIdleTimeout as error:
            hooks.on_attempt_end(attempt.summary(
                AttemptOutcome.IDLE, ChatReason.STREAM_INTERRUPTED, report=True, error=error,
            ))
            raise ChatError(ChatFailure.IDLE) from None
        except (TimeoutError, APIError) as error:
            self._upstream_failure(attempt, plan.candidate, hooks, number, error, model.refused)
        except (asyncio.CancelledError, GeneratorExit) as error:
            outcome = AttemptOutcome.CLOSED if isinstance(error, GeneratorExit) else AttemptOutcome.CANCELLED
            hooks.on_attempt_end(attempt.summary(outcome, None, error=error))
            raise
        except Exception as error:
            hooks.on_attempt_end(attempt.summary(AttemptOutcome.UNEXPECTED, ChatReason.INTERNAL_ERROR, error=error))
            raise
        else:
            async with aclosing(self._finish_chat(plan.candidate, model, attempt, hooks)) as final:
                async for chunk in final:
                    yield chunk

    async def _finish_chat(
        self, candidate: Candidate, model: ChatOpenAIWithThinkingProgress, attempt: _ChatAttempt, hooks: AttemptHooks,
    ) -> AsyncGenerator[AIMessageChunk]:
        if model.refused:
            attempt.finish_signal = ChatReason.UPSTREAM_REJECTED
        output = attempt.finish(hooks)
        if not attempt.completed:
            if attempt.finish_signal is None:
                self.cool_down(candidate, TimeoutError())
            return
        if output is not None and not attempt.saw_tool:
            yield output
        self.mark_success(candidate)
        if output is not None and attempt.saw_tool:
            yield output

    async def stream_chat(
        self, request: ChatRequest, *, hooks: AttemptHooks | None = None,
    ) -> AsyncGenerator[AIMessageChunk]:
        """入口同步复核一次冷却。之后使用本拍快照，门控失败不计作上游尝试。"""
        hooks = hooks or AttemptHooks()
        available = {c.revision_key for c in self.available([p.candidate for p in request.plans])}
        plans = [p for p in request.plans if p.candidate.revision_key in available]
        tool_rejected = False
        for index, plan in enumerate(plans):
            after = NextAction.FALLBACK if index + 1 < len(plans) else NextAction.STOP
            model = chat_model(self._http, plan)
            for number in range(1, MAX_ATTEMPTS + 1):
                attempt = _ChatAttempt(bool(request.tools), after)
                model.begin_attempt(hooks.on_milestone)
                await hooks.before_dispatch()
                hooks.on_attempt_start(plan.candidate, number)
                async with aclosing(self._run_chat(request, plan, model, attempt, hooks, number)) as chunks:
                    async for chunk in chunks:
                        yield chunk
                if attempt.completed:
                    return
                tool_rejected |= attempt.tool_rejected
                if attempt.next_action != NextAction.RETRY:
                    break
        raise ChatError(ChatFailure.TOOLS if tool_rejected else ChatFailure.UNAVAILABLE)
