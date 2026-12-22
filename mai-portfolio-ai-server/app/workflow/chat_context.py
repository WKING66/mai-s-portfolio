from urllib.parse import urlsplit

from langchain_core.messages import BaseMessage, HumanMessage, SystemMessage

from app.contracts.wire import ExecutionRejected
from app.gateway.public import Candidate, CandidatePlan, ChatParameters

CONTEXT_TOKENS = 32_768


def _fit_shared_history(
    system_prompt: str,
    history: list[BaseMessage],
    user_turn: str,
    *,
    reserve_tokens: int,
) -> list[BaseMessage]:
    """按第一拍最严格预算（含 DeepSeek 历史折叠余量）裁剪历史，供两拍共享同一历史切片以防前缀分叉。"""
    available = CONTEXT_TOKENS - reserve_tokens
    trimmed: list[BaseMessage] = [SystemMessage(system_prompt), *history, HumanMessage(user_turn)]
    while len(trimmed) > 2 and 32 + sum(len(message.text.encode("utf-8")) + 32 for message in trimmed) > available:
        del trimmed[1:min(3, len(trimmed) - 1)]
    return trimmed[1:-1]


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


def prepare_chat_candidates(
    available: list[Candidate], messages: list[BaseMessage],
    max_output_tokens: int | None, use_tool_routing_context: bool, enable_think: bool | None,
) -> list[CandidatePlan]:
    """为每个可用候选校验参数并按上下文窗口裁剪消息；超限候选跳过，其余保留顺序。"""
    eligible: list[CandidatePlan] = []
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
        except ExecutionRejected as error:
            if error.code != "CONTEXT_LIMIT":
                raise
            continue
        eligible.append(CandidatePlan(
            candidate, parameters.max_output_tokens, context,
            parameters.enable_think if enable_think is None else enable_think,
        ))
    return eligible
