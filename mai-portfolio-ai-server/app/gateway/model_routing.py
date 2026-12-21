import asyncio
import logging
from time import monotonic
from typing import Any, cast

from httpx import AsyncClient, ConnectError, ConnectTimeout
from openai import (
    APIConnectionError,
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
    AttemptOutcome,
    AttemptSummary,
    Candidate,
    EmbeddingBatchResponse,
    EmbeddingProtocolError,
    EmbeddingUnavailable,
    NextAction,
)
from .openai_compat import SAFE_PROVIDER_CODES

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
