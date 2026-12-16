import asyncio
from contextlib import aclosing
from dataclasses import dataclass
from typing import Any

from cryptography.fernet import InvalidToken
from httpx import AsyncClient
from langchain_openai import ChatOpenAI, OpenAIEmbeddings
from openai import APIConnectionError, APIStatusError
from pydantic import SecretStr

from app.config import Settings, decrypt_provider_key
from app.contracts.model_catalog import (
    ChatParameters,
    EmbeddingParameters,
    ModelConfig,
    ModelProvider,
    ModelType,
)
from app.contracts.wire import ExecutionRejected, WireModel
from app.provider.model_routing import MODEL_RESPONSE_TIMEOUT, chat_extra_body
from app.provider.provider_http import provider_http_client
from app.storage.database import Sessions, read_session

CONNECTION_PROBE_TEXT = "请只回答：连接成功"
CHAT_PROBE_TIMEOUT = 10


class ModelProbeView(WireModel):
    ok: bool
    code: str | None = None
    dimensions: int | None = None


@dataclass(frozen=True, slots=True)
class ProbeTarget:
    model_type: int
    model_key: str
    base_url: str
    api_key: SecretStr
    config: dict[str, Any]


async def probe_target(sessions: Sessions, settings: Settings, model_id: int) -> ProbeTarget | ModelProbeView:
    async with read_session(sessions, "probe_config") as session:
        model = await session.get(ModelConfig, model_id)
        if model is None:
            raise ExecutionRejected(404, "MODEL_NOT_FOUND", "模型配置不存在。")
        provider = await session.get(ModelProvider, model.model_provider_id)
        if provider is None or provider.api_key is None:
            return ModelProbeView(ok=False, code="PROVIDER_KEY_REQUIRED")
        try:
            api_key = decrypt_provider_key(settings, provider.api_key)
        except (ValueError, InvalidToken):
            return ModelProbeView(ok=False, code="PROVIDER_KEY_UNAVAILABLE")
        return ProbeTarget(model.model_type, model.model_key, provider.base_url, api_key, model.config)


async def probe_model(sessions: Sessions, settings: Settings, model_id: int) -> ModelProbeView:
    # 先结束数据库读事务再出网，供应商故障不占用业务池。
    target = await probe_target(sessions, settings, model_id)
    if isinstance(target, ModelProbeView):
        return target
    return await probe_provider(target)


async def probe_provider(target: ProbeTarget) -> ModelProbeView:
    try:
        async with provider_http_client() as http:
            if target.model_type == ModelType.CHAT:
                return await probe_chat(target, http)
            return await probe_embedding(target, http)
    except TimeoutError:
        return ModelProbeView(ok=False, code="MODEL_TIMEOUT")
    except APIConnectionError:
        return ModelProbeView(ok=False, code="MODEL_CONNECTION_FAILED")
    except APIStatusError as error:
        # 只返回稳定状态。供应商原始错误可能包含凭证或调用细节。
        if error.code == "AllocationQuota.FreeTierOnly":
            return ModelProbeView(ok=False, code="MODEL_FREE_QUOTA_EXHAUSTED")
        return ModelProbeView(ok=False, code="MODEL_REQUEST_REJECTED")


async def probe_chat(target: ProbeTarget, http: AsyncClient) -> ModelProbeView:
    parameters = ChatParameters.model_validate(target.config)
    chat = ChatOpenAI(
        model=target.model_key,
        base_url=target.base_url,
        api_key=target.api_key,
        max_retries=0,
        use_responses_api=False,
        extra_body=chat_extra_body(target.base_url, target.model_key, parameters.enable_think),
        http_async_client=http,
    )
    async with aclosing(chat.astream(  # type: ignore[arg-type]
        CONNECTION_PROBE_TEXT, max_completion_tokens=parameters.max_output_tokens
    )) as stream:
        # 思考模型先返回推理片段，继续等到正文才判定通过。
        async with asyncio.timeout(CHAT_PROBE_TIMEOUT):
            async with asyncio.timeout(MODEL_RESPONSE_TIMEOUT):
                first = await anext(stream, None)
            if first is not None and first.text:
                return ModelProbeView(ok=True)
            async for chunk in stream:
                if chunk.text:
                    return ModelProbeView(ok=True)
    return ModelProbeView(ok=False, code="EMPTY_MODEL_RESPONSE")


async def probe_embedding(target: ProbeTarget, http: AsyncClient) -> ModelProbeView:
    parameters = EmbeddingParameters.model_validate(target.config)
    embedding = OpenAIEmbeddings(
        model=target.model_key,
        base_url=target.base_url,
        api_key=target.api_key,
        dimensions=parameters.dimensions,
        max_retries=0,
        http_async_client=http,
        check_embedding_ctx_length=False,
    )
    async with asyncio.timeout(MODEL_RESPONSE_TIMEOUT):
        vector = await embedding.aembed_query(CONNECTION_PROBE_TEXT)
    if not vector or parameters.dimensions not in (None, len(vector)):
        return ModelProbeView(ok=False, code="EMBEDDING_DIMENSION_MISMATCH", dimensions=len(vector))
    return ModelProbeView(ok=True, dimensions=len(vector))
