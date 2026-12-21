from typing import TYPE_CHECKING

from .contracts import (
    MODEL_RESPONSE_TIMEOUT,
    ApiProtocol,
    Candidate,
    ChatParameters,
    EmbeddingParameters,
    GatewayError,
    GatewayErrorReason,
    GatewayWireModel,
    ModelProbeView,
    ModelType,
    ProbeTarget,
    RouteType,
    WalletBalance,
    WalletProvider,
    WalletsView,
    WalletView,
)
from .model_probe import probe_provider
from .openai_compat import chat_extra_body
from .provider_http import provider_http_client, validate_provider_url
from .wallet_reader import WALLET_READ_TIMEOUT, WalletReader

if TYPE_CHECKING:
    from .repository.catalog import (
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
    "MODEL_RESPONSE_TIMEOUT",
    "ApiProtocol",
    "Candidate",
    "ChatParameters",
    "EmbeddingParameters",
    "GatewayError",
    "GatewayErrorReason",
    "GatewayWireModel",
    "ModelType",
    "RouteType",
    "chat_extra_body",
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
