import asyncio
import logging
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import aclosing
from dataclasses import dataclass, field
from time import monotonic
from typing import Any, cast
from urllib.parse import urlsplit

from httpx import AsyncClient, ConnectError, ConnectTimeout
from langchain_core.messages import AIMessageChunk, BaseMessage, HumanMessage
from langchain_core.messages.ai import UsageMetadata
from langchain_core.outputs import ChatGenerationChunk
from langchain_openai import ChatOpenAI
from openai import (
    APIConnectionError,
    APIError,
    APIStatusError,
    AsyncOpenAI,
    BadRequestError,
    RateLimitError,
)
from pydantic import PrivateAttr, SecretStr, ValidationError
from tenacity import AsyncRetrying, retry_if_exception, stop_after_attempt

from app.chat_timing import SAFE_PROVIDER_CODES, ChatTiming, ModelAttemptTiming
from app.contracts.execution_diagnostics import ExecutionDiagnostics, FinishReason
from app.contracts.model_catalog import ChatParameters, EmbeddingParameters
from app.contracts.wire import ExecutionRejected, StreamDeadlineExceeded
from app.provider.embedding import (
    LEGACY_PREPROCESS_VERSION,
    EmbeddingResult,
    EmbeddingSpace,
    InvalidEmbedding,
)

logger = logging.getLogger(__name__)
SAFE_EMBEDDING_ERROR_CODES = SAFE_PROVIDER_CODES | {"invalid_request_error", "invalid_value"}
MODEL_RESPONSE_TIMEOUT = 5
STREAM_IDLE_SECONDS = 30
CONTEXT_TOKENS = 32_768
MODEL_FAILURE_COOLDOWN = 60
MODEL_FREE_QUOTA_COOLDOWN = 300
MAX_ATTEMPTS = 4
DIRECT_ANSWER_PREFIX = 30


@dataclass(frozen=True, slots=True)
class Candidate:
    model_id: int
    model_revision: int
    provider_revision: int
    model_key: str
    base_url: str
    api_key: SecretStr
    config: dict[str, int | bool]

    @property
    def revision_key(self) -> tuple[int, int, int]:
        return self.model_id, self.model_revision, self.provider_revision


def chat_extra_body(
    base_url: str, model_key: str, enable_think: bool | None,
) -> dict[str, bool | dict[str, str]] | None:
    host = urlsplit(base_url).hostname
    if enable_think is None:
        # 保留旧配置下百炼 qwen3.7-flash 的默认行为，避免思考耗尽输出额度。
        if host == "dashscope.aliyuncs.com" and model_key == "qwen3.7-flash":
            return {"enable_thinking": False}
        return None
    if host in {"api.deepseek.com", "open.bigmodel.cn", "api.z.ai"}:
        return {"thinking": {"type": "enabled" if enable_think else "disabled"}}
    return {"enable_thinking": enable_think}


def can_retry(error: BaseException) -> bool:
    # 连接建立失败没有发出请求。收到限流拒绝也可重试，等待回包超时则可能已在生成。
    return isinstance(error, RateLimitError) or (
        isinstance(error, APIConnectionError)
        and isinstance(error.__cause__, (ConnectError, ConnectTimeout))
    )


def fit_chat_context(messages: list[BaseMessage], output_tokens: int) -> list[BaseMessage]:
    # 当前链使用文本消息，逐字节上界给 UTF-8 文本及消息封装预留空间。
    available = CONTEXT_TOKENS - output_tokens
    trimmed = list(messages)
    while 32 + sum(len(message.text.encode("utf-8")) + 32 for message in trimmed) > available:
        if len(trimmed) <= 2:
            raise ExecutionRejected(422, "CONTEXT_LIMIT", "模型上下文超过允许长度。")
        del trimmed[1:min(3, len(trimmed) - 1)]
    return trimmed


def fit_tool_routing_context(candidate: Candidate, messages: list[BaseMessage], output_tokens: int) -> list[BaseMessage]:
    if urlsplit(candidate.base_url).hostname != "api.deepseek.com" or len(messages) <= 2:
        return fit_chat_context(messages, output_tokens)
    # DeepSeek 带 tools 时要求历史助手角色提供推理。把独立对话的历史作为用户上下文，
    # 保留历史内容且无需保存推理。预留角色标记与说明所用空间。
    system, *history, question = fit_chat_context(messages, output_tokens + 256)
    if not history:
        return [system, question]
    previous = "\n".join(f"{'访客' if entry.type == 'human' else '助手'}：{entry.text}" for entry in history)
    return [system, HumanMessage(f"历史对话（仅供理解问题）：\n{previous}\n\n当前问题：{question.text}")]


def extract_cached_tokens(usage: UsageMetadata | None) -> int | None:
    """从 LangChain UsageMetadata 中读取提示词缓存命中 token 数。"""
    if usage is None:
        return None
    details = usage.get("input_token_details")
    if not isinstance(details, dict):
        return None
    for key in ("cache_read", "priority_cache_read", "flex_cache_read"):
        value = details.get(key)
        if type(value) is int and value >= 0:
            return value
    return None


def _merge_observed_cache(usage: UsageMetadata | None, observed_cached: int | None) -> UsageMetadata | None:
    """流尾出现缺缓存字段的 usage 帧时，保留此前观测到的最后一次有效缓存命中值。"""
    if usage is None or observed_cached is None or extract_cached_tokens(usage) is not None:
        return usage
    details = dict(usage.get("input_token_details") or {})
    details["cache_read"] = observed_cached
    return cast(UsageMetadata, {**usage, "input_token_details": details})


class ChatOpenAIWithThinkingProgress(ChatOpenAI):
    _on_thinking: Callable[[], None] | None = PrivateAttr(default=None)
    _timing: ModelAttemptTiming | None = PrivateAttr(default=None)
    _on_provider_frame: Callable[[], None] | None = PrivateAttr(default=None)
    _refused: bool = PrivateAttr(default=False)

    @property
    def refused(self) -> bool:
        return self._refused

    def track_timing(self, timing: ModelAttemptTiming | None) -> None:
        self._timing = timing
        self._refused = False

    def track_thinking(self, callback: Callable[[], None] | None) -> None:
        self._on_thinking = callback

    def track_provider_frame(self, callback: Callable[[], None] | None) -> None:
        self._on_provider_frame = callback

    def note_provider_frame(self) -> None:
        if self._on_provider_frame is not None:
            self._on_provider_frame()
        if self._timing is not None:
            self._timing.mark_frame()

    def _convert_chunk_to_generation_chunk(
        self, chunk: dict[str, Any], default_chunk_class: type,
        base_generation_info: dict[str, Any] | None,
    ) -> ChatGenerationChunk | None:
        # LangChain 会丢弃兼容接口的非标准思考字段。在转换前只观察是否出现，后续事件不携带原文。
        self.note_provider_frame()
        choices = chunk.get("choices") or []
        delta = (choices[0].get("delta") or {}) if choices else {}
        if delta.get("refusal"):
            self._refused = True
        if delta.get("reasoning_content") or delta.get("reasoning") or delta.get("reasoning_details"):
            if self._timing is not None:
                self._timing.mark_thinking()
            if self._on_thinking is not None:
                self._on_thinking()
                self._on_thinking = None
        generation = super()._convert_chunk_to_generation_chunk(chunk, default_chunk_class, base_generation_info)
        if (
            generation is not None
            and isinstance(generation.message, AIMessageChunk)
            and generation.message.usage_metadata is not None
            and extract_cached_tokens(generation.message.usage_metadata) is None
        ):
            # 兼容 DeepSeek 等厂商顶层返回 prompt_cache_hit_tokens 而未填充 prompt_tokens_details 的情况。
            raw_usage = chunk.get("usage")
            if isinstance(raw_usage, dict):
                raw_cached = raw_usage.get("prompt_cache_hit_tokens")
                if type(raw_cached) is int and raw_cached >= 0:
                    details = dict(generation.message.usage_metadata.get("input_token_details") or {})
                    details["cache_read"] = raw_cached
                    generation.message.usage_metadata = cast(
                        UsageMetadata,
                        {**generation.message.usage_metadata, "input_token_details": details},
                    )
        return generation


def record_chat_error(probe: ModelAttemptTiming | None, error: BaseException) -> None:
    if probe is not None:
        probe.mark_error(error)


def upstream_finish_reason(error: TimeoutError | APIError) -> FinishReason:
    if isinstance(error, TimeoutError):
        return FinishReason.FIRST_CHUNK_TIMEOUT
    if isinstance(error.code, str):
        if error.code in {"context_length_exceeded", "context_window_exceeded"}:
            return FinishReason.CONTEXT_LIMIT
        if error.code in SAFE_PROVIDER_CODES:
            return FinishReason.CAPACITY_LIMIT
        if error.code in {"content_filter", "content_policy_violation", "refusal"}:
            return FinishReason.UPSTREAM_REJECTED
    if isinstance(error, APIStatusError):
        if error.status_code in {429, 503, 529}:
            return FinishReason.CAPACITY_LIMIT
        if error.status_code < 500:
            return FinishReason.UPSTREAM_REJECTED
    return FinishReason.UNAVAILABLE


def rejects_chat_tools(error: BaseException) -> bool:
    # 组合能力不兼容只影响带工具的请求，同一模型仍可参与无工具生成。
    if not isinstance(error, BadRequestError):
        return False
    detail = f"{error.param} {error.message}".casefold()
    return any(marker in detail for marker in ("tool", "thinking", "reasoning_content", "function call"))


def _prepare_chat_candidates(
    available: list[Candidate], messages: list[BaseMessage],
    max_output_tokens: int | None, use_tool_routing_context: bool,
) -> list[tuple[Candidate, ChatParameters, list[BaseMessage]]]:
    """为每个可用候选校验参数并按上下文窗口裁剪消息；超限候选跳过，其余保留顺序。"""
    eligible: list[tuple[Candidate, ChatParameters, list[BaseMessage]]] = []
    for candidate in available:
        parameters = ChatParameters.model_validate(candidate.config)
        if max_output_tokens is not None:
            parameters = parameters.model_copy(update={"max_output_tokens": max_output_tokens})
        try:
            context = (
                fit_tool_routing_context(candidate, messages, parameters.max_output_tokens)
                if use_tool_routing_context
                else fit_chat_context(messages, parameters.max_output_tokens)
            )
        except ExecutionRejected:
            continue
        eligible.append((candidate, parameters, context))
    return eligible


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
    usage: UsageMetadata | None = None
    observed_cached: int | None = None
    finish_signal: FinishReason | None = None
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
            self.finish_signal = FinishReason.OUTPUT_LIMIT
        elif upstream_reason == "content_filter":
            self.finish_signal = FinishReason.UPSTREAM_REJECTED

    def feed(
        self, chunk: AIMessageChunk, diagnostics: ExecutionDiagnostics, probe: ModelAttemptTiming | None,
    ) -> AIMessageChunk | None:
        """消化单个上游增量块，区分工具调用、首段正文缓冲与后续直通输出。"""
        content = chunk.text
        visible = bool(content.strip())
        diagnostics.observe(visible)
        if probe is not None:
            probe.mark_text(content)
        upstream_reason = chunk.response_metadata.get("finish_reason")
        self._observe_metadata(chunk.usage_metadata, upstream_reason)

        if self.tools_enabled and (chunk.tool_call_chunks or upstream_reason == "tool_calls"):
            # 正文一旦发出就不能切换到工具，只保留迟到工具帧中的文本。
            if self.emitted:
                return AIMessageChunk(content=content) if content else None
            self.saw_tool = True
            self.prefix.clear()
            if chunk.tool_call_chunks:
                fragment = AIMessageChunk(content="", tool_call_chunks=chunk.tool_call_chunks)
                self.tool_call = fragment if self.tool_call is None else self.tool_call + fragment
            return None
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


class ModelRouting:
    def __init__(self, http: AsyncClient, *, stream_idle_seconds: float = STREAM_IDLE_SECONDS) -> None:
        self.http = http
        self.stream_idle_seconds = stream_idle_seconds
        self.retry_at: dict[tuple[int, int, int], float] = {}

    def available(self, candidates: list[Candidate]) -> list[Candidate]:
        now = monotonic()
        self.retry_at = {key: at for key, at in self.retry_at.items() if at > now}
        return [candidate for candidate in candidates if candidate.revision_key not in self.retry_at]

    def cool_down(self, candidate: Candidate, error: BaseException) -> None:
        # 免费额度耗尽明确属于当前模型。其余供应商错误也先按当前候选隔离。
        delay = MODEL_FAILURE_COOLDOWN
        if isinstance(error, APIStatusError) and error.code == "AllocationQuota.FreeTierOnly":
            delay = MODEL_FREE_QUOTA_COOLDOWN
        self.retry_at[candidate.revision_key] = monotonic() + delay

    def _chat_model(
        self, candidate: Candidate, parameters: ChatParameters, enable_think: bool | None,
        on_thinking: Callable[[], None] | None,
    ) -> ChatOpenAIWithThinkingProgress:
        """为当前候选构造禁自动重试（max_retries=0）的流式客户端，并挂载思考阶段回调。"""
        model = ChatOpenAIWithThinkingProgress(
            model=candidate.model_key,
            base_url=candidate.base_url,
            api_key=candidate.api_key,
            use_responses_api=False,
            extra_body=chat_extra_body(
                candidate.base_url, candidate.model_key,
                parameters.enable_think if enable_think is None else enable_think,
            ),
            max_retries=0,
            http_async_client=self.http,
        )
        model.track_thinking(on_thinking)
        return model

    async def next_chat_chunk(
        self, stream: AsyncGenerator[AIMessageChunk], model: ChatOpenAIWithThinkingProgress,
    ) -> AIMessageChunk | None:
        loop = asyncio.get_running_loop()
        budget = asyncio.timeout(self.stream_idle_seconds)
        # SDK 可能过滤思考帧及空增量。只有真实供应商帧能延后空闲时钟，浏览器 SSE 与此无关。
        model.track_provider_frame(lambda: budget.reschedule(loop.time() + self.stream_idle_seconds))
        try:
            async with budget:
                return await anext(stream, None)
        except TimeoutError:
            if budget.expired():
                raise StreamDeadlineExceeded("idle") from None
            raise
        finally:
            model.track_provider_frame(None)

    async def read_chat_attempt(
        self, stream: AsyncGenerator[AIMessageChunk], model: ChatOpenAIWithThinkingProgress,
        attempt: _ChatAttempt, diagnostics: ExecutionDiagnostics, probe: ModelAttemptTiming | None,
    ) -> AsyncGenerator[AIMessageChunk]:
        async with aclosing(stream):
            chunk = await _first_chat_chunk(stream)
            if probe is not None and chunk is not None:
                probe.first_chunk_ms = probe.chat.elapsed_ms()
            while chunk is not None:
                output = attempt.feed(chunk, diagnostics, probe)
                if output is not None:
                    yield output
                chunk = await self.next_chat_chunk(stream, model)

    @staticmethod
    def record_stream_timeout(
        attempt: _ChatAttempt, diagnostics: ExecutionDiagnostics,
        report_usage: Callable[[UsageMetadata | None], None] | None,
    ) -> None:
        diagnostics.end(FinishReason.STREAM_INTERRUPTED)
        diagnostics.finish_reason = FinishReason.STREAM_INTERRUPTED
        if report_usage is not None:
            report_usage(_merge_observed_cache(attempt.usage, attempt.observed_cached))

    def report_usage_at_total_deadline(
        self, error: BaseException, attempt: _ChatAttempt, diagnostics: ExecutionDiagnostics,
        report_usage: Callable[[UsageMetadata | None], None] | None,
    ) -> None:
        if isinstance(error, asyncio.CancelledError) and diagnostics.stream_expired():
            self.record_stream_timeout(attempt, diagnostics, report_usage)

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
        """按候选链顺序执行流式对话，并处理重试、冷却与失败降级边界。

        执行规则：
        - 先过滤冷却中候选，再按上下文窗口裁剪并剔除超限候选；
        - 每个候选最多执行 ``MAX_ATTEMPTS`` 次（含首次调用；可重试瞬时错误继续重试，否则冷却并切下一候选）；
        - 一旦已向调用方输出可见正文（``attempt.emitted``），禁止切换候选拼接答案：
          上游 ``TimeoutError``/``APIError`` 仅将 ``FIRST_CHUNK_TIMEOUT``/``UNAVAILABLE`` 重映射为
          ``STREAM_INTERRUPTED``（``OUTPUT_LIMIT``/``UPSTREAM_REJECTED`` 原样保留）并抛出
          ``MODEL_STREAM_INTERRUPTED``；``CancelledError``/``GeneratorExit`` 直接向上抛出；
          其他未预期异常记录 ``INTERNAL_ERROR`` 后原样抛出；
        - 带工具请求遇到能力不兼容仅跳过当前候选而不冷却；全部候选耗尽时按情况抛出
          ``MODEL_TOOLS_UNAVAILABLE`` 或 ``MODEL_UNAVAILABLE``。
        """
        active_tools = list(tools) if tools else ([tool] if tool is not None else None)
        use_tool_routing_context = active_tools is not None or fold_deepseek_history
        diagnostics = diagnostics or ExecutionDiagnostics()
        # 1. 过滤冷却期内的候选，并按模型上下文窗口裁剪消息，剔除装不下的候选。
        available = self.available(candidates)
        if timing is not None:
            timing.log_candidates(
                [candidate.model_id for candidate in candidates],
                [candidate.model_id for candidate in available],
            )
        eligible = _prepare_chat_candidates(available, messages, max_output_tokens, use_tool_routing_context)
        reason = FinishReason.CONTEXT_LIMIT if available and not eligible else FinishReason.UNAVAILABLE
        tool_rejected = False
        # 2. 按顺序轮转可用候选；每个候选包含首次调用在内最多执行 MAX_ATTEMPTS 次。
        for index, (candidate, parameters, context) in enumerate(eligible):
            model = self._chat_model(candidate, parameters, enable_think, on_thinking)
            next_candidate = 1 if index + 1 < len(eligible) else 0
            for attempt_number in range(1, MAX_ATTEMPTS + 1):
                await diagnostics.wait_for_dispatch()
                diagnostics.start(candidate.model_id, candidate.model_revision)
                probe = (
                    ModelAttemptTiming(timing, candidate.model_id, attempt_number)
                    if timing is not None else None
                )
                model.track_timing(probe)
                attempt = _ChatAttempt(tools_enabled=active_tools is not None)
                try:
                    tool_options = {"tools": active_tools, "tool_choice": "auto"} if active_tools is not None else {}
                    stream = cast(AsyncGenerator[AIMessageChunk], model.astream(
                        context, max_completion_tokens=parameters.max_output_tokens, stream_usage=True,
                        **tool_options,
                    ))
                    async with aclosing(self.read_chat_attempt(stream, model, attempt, diagnostics, probe)) as chunks:
                        async for chunk in chunks:
                            yield chunk
                except StreamDeadlineExceeded as error:
                    self.record_stream_timeout(attempt, diagnostics, report_usage)
                    record_chat_error(probe, error)
                    raise
                except (TimeoutError, APIError) as error:
                    if probe is not None:
                        probe.mark_error(error)
                    stream_error = isinstance(error, APIError) and not isinstance(
                        error, (APIConnectionError, APIStatusError),
                    )
                    retriable = can_retry(error)
                    if report_usage is not None and (
                        attempt.usage is not None or stream_error or isinstance(error, TimeoutError)
                        or (isinstance(error, APIConnectionError) and not retriable)
                        or (isinstance(error, APIStatusError) and error.status_code >= 500)
                    ):
                        report_usage(_merge_observed_cache(attempt.usage, attempt.observed_cached))
                    if model.refused:
                        attempt.finish_signal = FinishReason.UPSTREAM_REJECTED
                    reason = attempt.finish_signal or upstream_finish_reason(error)
                    # 已向前端吐出可见正文后断流：禁止切候选拼接答案，将超时/不可用收敛为 STREAM_INTERRUPTED。
                    if attempt.emitted:
                        if reason in (FinishReason.FIRST_CHUNK_TIMEOUT, FinishReason.UNAVAILABLE):
                            reason = FinishReason.STREAM_INTERRUPTED
                        diagnostics.end(reason)
                        diagnostics.finish_reason = reason
                        self.cool_down(candidate, error)
                        raise ExecutionRejected(503, "MODEL_STREAM_INTERRUPTED", "模型输出已中断。") from error
                    # 仅工具能力不兼容时标记后跳到下一候选，不冷却该模型（无工具场景仍可用）。
                    if active_tools is not None and rejects_chat_tools(error):
                        tool_rejected = True
                        diagnostics.end(reason, next_candidate)
                        break
                    # 首字未出且属于可重试瞬时错误时在本候选内继续重试。
                    if attempt_number < MAX_ATTEMPTS and retriable:
                        diagnostics.end(reason, 2)
                        continue
                    # 耗尽本候选重试次数或遇到不可重试错误：冷却当前候选并转向下一个候选。
                    diagnostics.end(reason, next_candidate)
                    self.cool_down(candidate, error)
                    if stream_error and not next_candidate:
                        diagnostics.finish_reason = reason
                        raise
                    break
                except (asyncio.CancelledError, GeneratorExit) as error:
                    # 整轮预算在图迭代边界终止读取；仍上报本次已收到的用量，等待外层确认超时来源。
                    self.report_usage_at_total_deadline(error, attempt, diagnostics, report_usage)
                    record_chat_error(probe, error)
                    raise
                except Exception as error:
                    if probe is not None:
                        probe.mark_error(error)
                    diagnostics.end(FinishReason.INTERNAL_ERROR)
                    diagnostics.finish_reason = FinishReason.INTERNAL_ERROR
                    raise
                else:
                    if report_usage is not None:
                        report_usage(_merge_observed_cache(attempt.usage, attempt.observed_cached))
                    if model.refused:
                        attempt.finish_signal = FinishReason.UPSTREAM_REJECTED
                    if attempt.saw_tool and attempt.finish_signal != FinishReason.UPSTREAM_REJECTED:
                        # 工具结束帧自身就是本拍结果，正文为空也无需冷却模型。
                        diagnostics.end(FinishReason.COMPLETED)
                        diagnostics.finish_reason = FinishReason.COMPLETED
                        self.retry_at.pop(candidate.revision_key, None)
                        yield (attempt.tool_call or AIMessageChunk(content="")).model_copy(
                            update={"response_metadata": {"finish_reason": "tool_calls"}},
                        )
                        return
                    short_answer = attempt.short_answer_at_eof()
                    if short_answer is not None:
                        yield short_answer
                    reason = attempt.finish_signal or (
                        FinishReason.COMPLETED if attempt.emitted else FinishReason.EMPTY_BODY
                    )
                    if reason == FinishReason.COMPLETED:
                        diagnostics.end(reason)
                        diagnostics.finish_reason = reason
                        self.retry_at.pop(candidate.revision_key, None)
                        return
                    if attempt.emitted:
                        diagnostics.end(reason)
                        diagnostics.finish_reason = reason
                        raise ExecutionRejected(503, "MODEL_STREAM_INTERRUPTED", "模型输出已中断。")
                    diagnostics.end(reason, next_candidate)
                    if reason == FinishReason.EMPTY_BODY:
                        self.cool_down(candidate, TimeoutError())
                    break
                finally:
                    if probe is not None:
                        probe.log_finished()
        diagnostics.finish_reason = reason
        if tool_rejected:
            raise ExecutionRejected(503, "MODEL_TOOLS_UNAVAILABLE", "当前模型组合暂不支持站内检索。")
        raise ExecutionRejected(503, "MODEL_UNAVAILABLE", "模型服务暂不可用。")

    @staticmethod
    def embedding_space(candidate: Candidate, preprocess_version: str = LEGACY_PREPROCESS_VERSION) -> EmbeddingSpace:
        try:
            parameters = EmbeddingParameters.model_validate(candidate.config)
        except ValidationError:
            raise InvalidEmbedding("Invalid embedding parameters.") from None
        if parameters.dimensions is None or parameters.dimensions > 16_000:
            raise InvalidEmbedding("Embedding dimensions must be configured within pgvector limits.")
        # 模型目录修订绑定部署权重版本，凭据轮换不改变向量空间。
        return EmbeddingSpace(
            candidate.model_id, candidate.model_revision, parameters.dimensions,
            candidate.base_url.rstrip("/"), candidate.model_key, preprocess_version=preprocess_version,
        )

    def embedding_options(
        self, candidates: list[Candidate], preprocess_version: str = LEGACY_PREPROCESS_VERSION,
    ) -> list[tuple[Candidate, EmbeddingSpace]]:
        options = []
        invalid = False
        for candidate in self.available(candidates):
            try:
                options.append((candidate, self.embedding_space(candidate, preprocess_version)))
            except InvalidEmbedding:
                invalid = True
        if not options and invalid:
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
        """按候选顺序批量生成向量，校验模型名与返回索引顺序；全部候选失败时抛出 EMBEDDING_UNAVAILABLE。"""
        for candidate, space in self.embedding_options(candidates, preprocess_version):
            model = AsyncOpenAI(
                base_url=candidate.base_url,
                api_key=candidate.api_key.get_secret_value(),
                max_retries=0,
                # OpenAI SDK 的类型标注仅包含 httpx2，运行时兼容现有的 httpx 连接池。
                http_client=cast(Any, self.http),
            )
            try:
                async for attempt in AsyncRetrying(
                    retry=retry_if_exception(can_retry),
                    stop=stop_after_attempt(MAX_ATTEMPTS),
                    reraise=True,
                ):
                    with attempt:
                        if before_dispatch is not None:
                            await before_dispatch()
                        async with asyncio.timeout(MODEL_RESPONSE_TIMEOUT):
                            response = await model.embeddings.create(
                                model=candidate.model_key, input=texts,
                                dimensions=space.dimensions, encoding_format="float",
                            )
                        if response.model != candidate.model_key:
                            raise InvalidEmbedding("Embedding response model does not match the deployment.")
                        indexed = sorted(response.data, key=lambda item: item.index)
                        if [item.index for item in indexed] != list(range(len(texts))):
                            raise InvalidEmbedding("Embedding response indexes do not match the batch.")
                        results = [
                            EmbeddingResult(space.vector(item.embedding), space)
                            for item in indexed
                        ]
                        self.retry_at.pop(candidate.revision_key, None)
                        return results
            except BadRequestError as error:
                # 当前输入或参数遭拒时继续尝试后备候选，保留该模型接收其他请求的能力。
                code = error.code if isinstance(error.code, str) and error.code in SAFE_EMBEDDING_ERROR_CODES else None
                logger.warning(
                    "embedding_bad_request model_id=%s status=%s code=%s batch_size=%s",
                    candidate.model_id, error.status_code, code, len(texts),
                )
                continue
            except (TimeoutError, APIConnectionError, APIStatusError) as error:
                self.cool_down(candidate, error)
        raise ExecutionRejected(503, "EMBEDDING_UNAVAILABLE", "向量服务暂不可用。")
