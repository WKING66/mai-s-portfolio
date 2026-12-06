import json

import httpx


def chat_sse(*frames: tuple[dict, str | None], usage: tuple[int, int] | None = None) -> httpx.Response:
    """构造兼容接口的实际 SSE 帧，交给生产 HTTP 客户端处理。"""
    base = {"id": "fixture", "object": "chat.completion.chunk", "created": 0, "model": "fixture"}
    chunks = [
        {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
        for delta, reason in frames
    ]
    if usage is not None:
        prompt, completion = usage
        chunks.append({**base, "choices": [], "usage": {
            "prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion,
        }})
    return httpx.Response(
        200, content="".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n",
        headers={"Content-Type": "text/event-stream"},
    )


def search_frames(arguments: str) -> tuple[tuple[dict, str | None], ...]:
    first = {"tool_calls": [{
        "index": 0, "id": "call_search", "type": "function",
        "function": {"name": "search_knowledge", "arguments": arguments[:5]},
    }]}
    rest = {"tool_calls": [{"index": 0, "function": {"arguments": arguments[5:]}}]}
    return (first, None), (rest, None), ({}, "tool_calls")
