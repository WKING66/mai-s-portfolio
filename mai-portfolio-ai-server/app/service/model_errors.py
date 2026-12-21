from app.contracts.wire import ExecutionRejected
from app.gateway.public import GatewayError, GatewayErrorReason

# 原因保留抛点语义，同一个公开错误码可以对应不同 HTTP 状态或提示。
MODEL_ERRORS: dict[GatewayErrorReason, tuple[int, str, str]] = {
    GatewayErrorReason.CATALOG_CONFLICT: (409, "CATALOG_CONFLICT", "供应商名称或模型配置已存在。"),
    GatewayErrorReason.CONFIG_REVISION_CONFLICT: (409, "REVISION_CONFLICT", "配置已被修改，请刷新后重试。"),
    GatewayErrorReason.EMBEDDING_ROUTE_MISMATCH: (422, "EMBEDDING_ROUTE_MISMATCH", "向量链候选的模型 ID 和有效维度必须与主配置一致。"),
    GatewayErrorReason.MODEL_IN_ROUTE: (409, "MODEL_IN_ROUTE", "请先移出执行链，再停用模型或变更其能力类型。"),
    GatewayErrorReason.MODEL_NOT_FOUND: (404, "MODEL_NOT_FOUND", "模型配置不存在。"),
    GatewayErrorReason.PROVIDER_DOMAIN_KEY_REQUIRED: (422, "PROVIDER_KEY_REQUIRED", "更换域名时请填写供应商密钥。"),
    GatewayErrorReason.PROVIDER_NOT_FOUND: (404, "PROVIDER_NOT_FOUND", "供应商配置不存在。"),
    GatewayErrorReason.PROVIDER_NOT_READY: (422, "PROVIDER_NOT_READY", "请先配置候选模型的供应商接入。"),
    GatewayErrorReason.ROUTE_MEMBER_NOT_FOUND: (422, "MODEL_NOT_FOUND", "执行链包含不存在的模型配置。"),
    GatewayErrorReason.ROUTE_PROVIDER_KEY_REQUIRED: (422, "PROVIDER_KEY_REQUIRED", "请先为供应商配置密钥。"),
    GatewayErrorReason.ROUTE_REVISION_CONFLICT: (409, "REVISION_CONFLICT", "执行链已被修改，请刷新后重试。"),
    GatewayErrorReason.ROUTE_TYPE_MISMATCH: (422, "ROUTE_TYPE_MISMATCH", "候选模型能力与执行链不匹配。"),
}


def model_error(error: GatewayError) -> ExecutionRejected:
    return ExecutionRejected(*MODEL_ERRORS[error.reason])
