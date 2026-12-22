from collections.abc import Callable
from typing import Any, cast
from urllib.parse import urlsplit

from httpx import AsyncClient
from langchain_core.messages import AIMessageChunk
from langchain_core.messages.ai import UsageMetadata
from langchain_core.outputs import ChatGenerationChunk
from langchain_openai import ChatOpenAI
from openai import APIConnectionError, APIError, APIStatusError, BadRequestError
from pydantic import PrivateAttr

from .contracts import AttemptMilestone, CandidatePlan, ChatReason

SAFE_PROVIDER_CODES = {
    "1302",
    "AllocationQuota.FreeTierOnly",
    "Throttling.AllocationQuota",
    "Throttling.BurstRate",
    "Throttling.RateQuota",
    "insufficient_quota",
    "limit_burst_rate",
    "limit_requests",
    "rate_limit_exceeded",
}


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


def merge_observed_cache(usage: UsageMetadata | None, observed_cached: int | None) -> UsageMetadata | None:
    """流尾出现缺缓存字段的 usage 帧时，保留此前观测到的最后一次有效缓存命中值。"""
    if usage is None or observed_cached is None or extract_cached_tokens(usage) is not None:
        return usage
    details = dict(usage.get("input_token_details") or {})
    details["cache_read"] = observed_cached
    return cast(UsageMetadata, {**usage, "input_token_details": details})


class ChatOpenAIWithThinkingProgress(ChatOpenAI):
    _milestone: Callable[[AttemptMilestone], None] = PrivateAttr()
    _on_provider_frame: Callable[[], None] | None = PrivateAttr(default=None)
    _refused: bool = PrivateAttr(default=False)

    @property
    def refused(self) -> bool:
        return self._refused

    def begin_attempt(self, milestone: Callable[[AttemptMilestone], None]) -> None:
        self._milestone = milestone
        self._refused = False

    def track_provider_frame(self, callback: Callable[[], None] | None) -> None:
        self._on_provider_frame = callback

    def note_provider_frame(self) -> None:
        if self._on_provider_frame is not None:
            self._on_provider_frame()
        self._milestone(AttemptMilestone.FRAME)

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
            self._milestone(AttemptMilestone.THINKING)
        generation = super()._convert_chunk_to_generation_chunk(chunk, default_chunk_class, base_generation_info)
        self._fill_cache(generation, chunk.get("usage"))
        return generation

    @staticmethod
    def _fill_cache(generation: ChatGenerationChunk | None, raw_usage: object) -> None:
        if (
            isinstance(raw_usage, dict)
            and generation is not None
            and isinstance(generation.message, AIMessageChunk)
            and generation.message.usage_metadata is not None
            and extract_cached_tokens(generation.message.usage_metadata) is None
        ):
            # 兼容 DeepSeek 等厂商顶层返回 prompt_cache_hit_tokens 而未填充 prompt_tokens_details 的情况。
            raw_cached = raw_usage.get("prompt_cache_hit_tokens")
            if type(raw_cached) is int and raw_cached >= 0:
                details = dict(generation.message.usage_metadata.get("input_token_details") or {})
                details["cache_read"] = raw_cached
                generation.message.usage_metadata = cast(
                    UsageMetadata,
                    {**generation.message.usage_metadata, "input_token_details": details},
                )


def upstream_finish_reason(error: TimeoutError | APIError) -> ChatReason:
    if isinstance(error, TimeoutError):
        return ChatReason.FIRST_CHUNK_TIMEOUT
    if isinstance(error.code, str):
        if error.code in {"context_length_exceeded", "context_window_exceeded"}:
            return ChatReason.CONTEXT_LIMIT
        if error.code in SAFE_PROVIDER_CODES:
            return ChatReason.CAPACITY_LIMIT
        if error.code in {"content_filter", "content_policy_violation", "refusal"}:
            return ChatReason.UPSTREAM_REJECTED
    return _status_reason(error)


def _status_reason(error: APIError) -> ChatReason:
    if isinstance(error, APIStatusError):
        if error.status_code in {429, 503, 529}:
            return ChatReason.CAPACITY_LIMIT
        if error.status_code < 500:
            return ChatReason.UPSTREAM_REJECTED
    return ChatReason.UNAVAILABLE


def rejects_chat_tools(error: BaseException) -> bool:
    # 组合能力不兼容只影响带工具的请求，同一模型仍可参与无工具生成。
    if not isinstance(error, BadRequestError):
        return False
    detail = f"{error.param} {error.message}".casefold()
    return any(marker in detail for marker in ("tool", "thinking", "reasoning_content", "function call"))


def chat_model(http: AsyncClient, plan: CandidatePlan) -> ChatOpenAIWithThinkingProgress:
    """为当前候选构造禁自动重试（max_retries=0）的流式客户端，并挂载思考阶段回调。"""
    candidate = plan.candidate
    return ChatOpenAIWithThinkingProgress(
        model=candidate.model_key,
        base_url=candidate.base_url,
        api_key=candidate.api_key,
        use_responses_api=False,
        extra_body=chat_extra_body(
            candidate.base_url, candidate.model_key,
            plan.enable_think,
        ),
        max_retries=0,
        http_async_client=http,
    )


def bare_stream_error(error: BaseException) -> bool:
    return isinstance(error, APIError) and not isinstance(error, (APIConnectionError, APIStatusError))


def uncertain_usage(error: BaseException, retriable: bool) -> bool:
    return (
        bare_stream_error(error) or isinstance(error, TimeoutError)
        or (isinstance(error, APIConnectionError) and not retriable)
        or (isinstance(error, APIStatusError) and error.status_code >= 500)
    )


def safe_error_fields(error: BaseException) -> tuple[str, int | None, str | None]:
    code = error.code if isinstance(error, APIError) else None
    status = error.status_code if isinstance(error, APIStatusError) else None
    return type(error).__name__, status, code if isinstance(code, str) and code in SAFE_PROVIDER_CODES else None
