import json

import httpx


def chat_sse(
    *frames: tuple[dict, str | None],
    usage: tuple[int, int] | None = None,
    cached_tokens: int | None = None,
    raw_cache_hit_tokens: int | None = None,
) -> httpx.Response:
    """构造兼容接口的实际 SSE 帧，交给生产 HTTP 客户端处理。"""
    base = {"id": "fixture", "object": "chat.completion.chunk", "created": 0, "model": "fixture"}
    chunks = [
        {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
        for delta, reason in frames
    ]
    if usage is not None:
        prompt, completion = usage
        usage_payload: dict[str, object] = {
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "total_tokens": prompt + completion,
        }
        if cached_tokens is not None:
            usage_payload["prompt_tokens_details"] = {"cached_tokens": cached_tokens}
        if raw_cache_hit_tokens is not None:
            usage_payload["prompt_cache_hit_tokens"] = raw_cache_hit_tokens
        chunks.append({**base, "choices": [], "usage": usage_payload})
    return httpx.Response(
        200, content="".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n",
        headers={"Content-Type": "text/event-stream"},
    )


def tool_frames(*calls: tuple[str, str]) -> tuple[tuple[dict, str | None], ...]:
    """构造单拍多工具调用的 SSE 帧序列。"""
    frames: list[tuple[dict, str | None]] = []
    for index, (name, arguments) in enumerate(calls):
        first = {"tool_calls": [{
            "index": index, "id": f"call_{index}_{name}", "type": "function",
            "function": {"name": name, "arguments": arguments[:5]},
        }]}
        frames.append((first, None))
        if arguments[5:]:
            rest = {"tool_calls": [{"index": index, "function": {"arguments": arguments[5:]}}]}
            frames.append((rest, None))
    frames.append(({}, "tool_calls"))
    return tuple(frames)


def search_frames(arguments: str) -> tuple[tuple[dict, str | None], ...]:
    first = {"tool_calls": [{
        "index": 0, "id": "call_search", "type": "function",
        "function": {"name": "search_knowledge", "arguments": arguments[:5]},
    }]}
    rest = {"tool_calls": [{"index": 0, "function": {"arguments": arguments[5:]}}]}
    return (first, None), (rest, None), ({}, "tool_calls")
