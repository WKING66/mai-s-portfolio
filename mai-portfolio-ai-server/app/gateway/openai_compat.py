from urllib.parse import urlsplit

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
