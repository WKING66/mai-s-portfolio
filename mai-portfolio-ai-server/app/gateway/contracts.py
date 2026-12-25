from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal
from enum import IntEnum, StrEnum
from typing import Any, Literal

from langchain_core.messages import BaseMessage
from langchain_core.messages.ai import UsageMetadata
from pydantic import BaseModel, Field, SecretStr
from pydantic.alias_generators import to_camel

MODEL_RESPONSE_TIMEOUT = 5


class GatewayWireModel(BaseModel):
    model_config = {
        "alias_generator": to_camel,
        "serialize_by_alias": True,
        "validate_by_name": True,
        "extra": "forbid",
    }


class ApiProtocol(IntEnum):
    OPENAI_COMPATIBLE = 1


class ModelType(IntEnum):
    CHAT = 1
    EMBEDDING = 2


class RouteType(IntEnum):
    CHAT_REPLY = 1
    EMBEDDING = 2

    @property
    def model_type(self) -> ModelType:
        return ModelType.CHAT if self is RouteType.CHAT_REPLY else ModelType.EMBEDDING


class ChatParameters(GatewayWireModel):
    max_output_tokens: int = Field(default=1024, gt=0, lt=32_768, strict=True)
    enable_think: bool | None = Field(default=None, strict=True)


class EmbeddingParameters(GatewayWireModel):
    dimensions: int | None = Field(default=None, gt=0, strict=True)


class GatewayErrorReason(StrEnum):
    CONFIG_REVISION_CONFLICT = "config_revision_conflict"
    ROUTE_REVISION_CONFLICT = "route_revision_conflict"
    CATALOG_CONFLICT = "catalog_conflict"
    PROVIDER_NOT_FOUND = "provider_not_found"
    PROVIDER_HAS_MODELS = "provider_has_models"
    PROVIDER_DOMAIN_KEY_REQUIRED = "provider_domain_key_required"
    ROUTE_PROVIDER_KEY_REQUIRED = "route_provider_key_required"
    MODEL_NOT_FOUND = "model_not_found"
    ROUTE_MEMBER_NOT_FOUND = "route_member_not_found"
    MODEL_IN_ROUTE = "model_in_route"
    EMBEDDING_ROUTE_MISMATCH = "embedding_route_mismatch"
    ROUTE_TYPE_MISMATCH = "route_type_mismatch"
    PROVIDER_NOT_READY = "provider_not_ready"


class GatewayError(Exception):
    def __init__(
        self, reason: GatewayErrorReason, *,
        route_types: tuple[RouteType, ...] = (), model_count: int | None = None,
    ) -> None:
        super().__init__(reason)
        self.reason = reason
        self.route_types = route_types
        self.model_count = model_count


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


class EmbeddingProtocolError(ValueError):
    pass


class EmbeddingUnavailable(Exception):
    pass


@dataclass(frozen=True, slots=True)
class EmbeddingBatchResponse:
    candidate: Candidate
    vectors: list[list[float]]


@dataclass(frozen=True, slots=True)
class CandidatePlan:
    candidate: Candidate
    max_output_tokens: int
    messages: list[BaseMessage]
    enable_think: bool | None


@dataclass(frozen=True, slots=True)
class ChatRequest:
    plans: list[CandidatePlan]
    tools: list[dict[str, Any]] | None = None
    idle_seconds: float = 30


class ChatReason(StrEnum):
    COMPLETED = "completed"
    FIRST_CHUNK_TIMEOUT = "first_chunk_timeout"
    EMPTY_BODY = "empty_body"
    STREAM_INTERRUPTED = "stream_interrupted"
    UPSTREAM_REJECTED = "upstream_rejected"
    CAPACITY_LIMIT = "capacity_limit"
    CONTEXT_LIMIT = "context_limit"
    OUTPUT_LIMIT = "output_limit"
    UNAVAILABLE = "unavailable"
    INTERNAL_ERROR = "internal_error"


class ChatFailure(StrEnum):
    UNAVAILABLE = "unavailable"
    TOOLS = "tools"
    INTERRUPTED = "interrupted"
    UPSTREAM_STREAM = "upstream_stream"
    IDLE = "idle"


class ChatError(Exception):
    def __init__(self, failure: ChatFailure) -> None:
        super().__init__(failure)
        self.failure = failure


class AttemptMilestone(StrEnum):
    FRAME = "frame"
    THINKING = "thinking"
    CHUNK = "chunk"
    VISIBLE_TEXT = "visible_text"


class AttemptOutcome(StrEnum):
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELLED = "cancelled"
    CLOSED = "closed"
    IDLE = "idle"
    UNEXPECTED = "unexpected"


class NextAction(IntEnum):
    STOP = 0
    FALLBACK = 1
    RETRY = 2


@dataclass(frozen=True, slots=True)
class AttemptSummary:
    outcome: AttemptOutcome
    next_action: NextAction = NextAction.STOP
    error_type: str | None = None
    http_status: int | None = None
    safe_code: str | None = None
    reason: ChatReason | None = None
    usage: UsageMetadata | None = None
    observed_cached: int | None = None
    report_usage: bool = False
    pending_short_answer: bool = False


class AttemptHooks:
    """异步门控放行后才记录尝试，观测钩子同步执行以维持派发与结算顺序。"""

    async def before_dispatch(self) -> None:
        pass

    def on_attempt_start(self, candidate: Candidate, attempt_number: int) -> None:
        pass

    def on_milestone(self, milestone: AttemptMilestone) -> None:
        pass

    def on_attempt_end(self, summary: AttemptSummary) -> None:
        pass


class ModelProbeView(GatewayWireModel):
    ok: bool
    code: str | None = None
    dimensions: int | None = None


@dataclass(frozen=True, slots=True)
class ProbeTarget:
    model_type: int
    model_key: str
    base_url: str
    api_key: SecretStr
    config: Mapping[str, int | bool]


class WalletBalance(GatewayWireModel):
    currency: str
    total_balance: Decimal


class WalletView(GatewayWireModel):
    provider_code: str
    wallet_key: str | None
    provider_ids: list[int]
    status: Literal["available", "stale", "unavailable", "unsupported"]
    balances: list[WalletBalance]
    queried_at: datetime | None = None


class WalletsView(GatewayWireModel):
    wallets: list[WalletView]


@dataclass(frozen=True, slots=True)
class WalletProvider:
    id: int
    provider_code: str
    wallet_key: str | None
    base_url: str
    api_key: str | None = field(repr=False)
    revision: int
