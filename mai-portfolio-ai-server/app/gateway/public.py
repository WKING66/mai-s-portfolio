from typing import TYPE_CHECKING

from .contracts import (
    MODEL_RESPONSE_TIMEOUT,
    ApiProtocol,
    AttemptHooks,
    AttemptMilestone,
    AttemptOutcome,
    AttemptSummary,
    Candidate,
    CandidatePlan,
    ChatError,
    ChatFailure,
    ChatParameters,
    ChatReason,
    ChatRequest,
    EmbeddingBatchResponse,
    EmbeddingParameters,
    EmbeddingProtocolError,
    EmbeddingUnavailable,
    GatewayError,
    GatewayErrorReason,
    GatewayWireModel,
    ModelProbeView,
    ModelType,
    NextAction,
    ProbeTarget,
    RouteType,
    WalletBalance,
    WalletProvider,
    WalletsView,
    WalletView,
)
from .model_probe import probe_provider
from .model_routing import MAX_ATTEMPTS, ModelRouting, can_retry
from .openai_compat import SAFE_PROVIDER_CODES, chat_extra_body, extract_cached_tokens
from .provider_http import provider_http_client, validate_provider_url
from .wallet_reader import WALLET_READ_TIMEOUT, WalletReader

if TYPE_CHECKING:
    from .repository.catalog import (
        delete_model,
        delete_provider,
        load_candidates,
        load_probe_target,
        load_wallet_providers,
        read_catalog,
        save_model,
        save_provider,
        save_route,
    )
    from .repository.catalog_models import (
        CatalogView,
        ModelConfig,
        ModelProvider,
        ModelRoute,
        ModelView,
        ModelWrite,
        ProviderView,
        ProviderWrite,
        RouteView,
        RouteWrite,
    )

# 运行时按名字加载目录，纯推理或运维调用无需加载 ORM 和表声明。
_CATALOG_MODELS = (
    "CatalogView",
    "ModelConfig",
    "ModelProvider",
    "ModelRoute",
    "ModelView",
    "ModelWrite",
    "ProviderView",
    "ProviderWrite",
    "RouteView",
    "RouteWrite",
)
_CATALOG_OPERATIONS = (
    "delete_model",
    "delete_provider",
    "load_candidates",
    "load_probe_target",
    "load_wallet_providers",
    "read_catalog",
    "save_model",
    "save_provider",
    "save_route",
)

# Runtime
__all__ = [
    "MAX_ATTEMPTS",
    "MODEL_RESPONSE_TIMEOUT",
    "SAFE_PROVIDER_CODES",
    "ApiProtocol",
    "AttemptHooks",
    "AttemptMilestone",
    "AttemptOutcome",
    "AttemptSummary",
    "Candidate",
    "CandidatePlan",
    "ChatError",
    "ChatFailure",
    "ChatParameters",
    "ChatReason",
    "ChatRequest",
    "EmbeddingBatchResponse",
    "EmbeddingParameters",
    "EmbeddingProtocolError",
    "EmbeddingUnavailable",
    "GatewayError",
    "GatewayErrorReason",
    "GatewayWireModel",
    "ModelRouting",
    "ModelType",
    "NextAction",
    "RouteType",
    "can_retry",
    "chat_extra_body",
    "extract_cached_tokens",
]

# Repository
__all__ += [
    "CatalogView",
    "ModelConfig",
    "ModelProvider",
    "ModelRoute",
    "ModelView",
    "ModelWrite",
    "ProviderView",
    "ProviderWrite",
    "RouteView",
    "RouteWrite",
    "delete_model",
    "delete_provider",
    "load_candidates",
    "load_probe_target",
    "load_wallet_providers",
    "read_catalog",
    "save_model",
    "save_provider",
    "save_route",
]

# Ops
__all__ += [
    "WALLET_READ_TIMEOUT",
    "ModelProbeView",
    "ProbeTarget",
    "WalletBalance",
    "WalletProvider",
    "WalletReader",
    "WalletView",
    "WalletsView",
    "probe_provider",
    "provider_http_client",
    "validate_provider_url",
]


def __getattr__(name: str) -> object:
    if name in _CATALOG_MODELS:
        from .repository import catalog_models

        return getattr(catalog_models, name)
    if name in _CATALOG_OPERATIONS:
        from .repository import catalog

        return getattr(catalog, name)
    raise AttributeError(f"{__name__} has no attribute {name!r}")
