"""只读发版验收。响应与凭据留在内存中，仅报告失败阶段。"""
import http.client
import json
import secrets
import sys
from pathlib import Path
from urllib.parse import urlsplit


def environment(data):
    return dict(item.decode().split("=", 1) for item in data.split(b"\0") if item)


def get(origin, path, token=None):
    # 手工 HTTP 请求不会自动跟随重定向或读取宿主代理配置。
    address = urlsplit(origin)
    connection = http.client.HTTPConnection(address.hostname, address.port, timeout=4)
    try:
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        connection.request("GET", path, headers=headers)
        response = connection.getresponse()
        return response.status, response.read(2 * 1024 * 1024)
    finally:
        connection.close()


def protected(origin, path, token):
    status, body = get(origin, path, token)
    if status != 200:
        raise ValueError("positive probe")
    for rejected in (None, secrets.token_urlsafe(48)):
        if get(origin, path, rejected)[0] not in (401, 403):
            raise ValueError("negative probe")
    return json.loads(body)


def java_data(origin, path, token):
    result = protected(origin, "/internal/v1/knowledge/" + path, token)
    if result["code"] != "OK":
        raise ValueError("Java envelope")
    return result["data"]


def verify_capacity(java, ai):
    # 核对实际容器进程环境，避免候选遗漏变量后以应用默认容量切流。
    if (java.get("SITE_GUIDE_CHAT_STREAMS_MAX_NEW"), java.get("SITE_GUIDE_CHAT_STREAMS_RESUME_RESERVE"),
            ai.get("EXECUTION_CONCURRENCY"), ai.get("EXECUTION_QUEUE_LIMIT")) != ("12", "4", "12", "4"):
        raise SystemExit("Read-only production check failed (chat capacity).")


def verify(java, ai):
    verify_capacity(java, ai)
    # 隔离引导的 AI 配置不得通过正式切流检查。
    if ai.get("AI_ENVIRONMENT") != "prod":
        raise ValueError("AI production environment")
    catalog = protected(java["SITE_GUIDE_AI_BASE_URL"], "/internal/v1/settings/catalog",
                        java["SITE_GUIDE_AI_TOKEN"])
    # 按接口枚举值核对有效路由，确保聊天（1）和向量化（2）均有模型。
    if not {1, 2} <= {
        route["type"] for route in catalog["routes"] if route["modelIds"]
    }:
        raise ValueError("model routes")
    space = protected(java["SITE_GUIDE_AI_BASE_URL"], "/internal/v1/knowledge/vector-space",
                      java["SITE_GUIDE_AI_TOKEN"])
    if not space["ragEnabled"] or space["status"] != "AVAILABLE":
        raise ValueError("vector space")
    # 用 API 返回的指纹确认当前索引与配置匹配，避免放行无法检索的部署。
    active_fp = space["activeSpace"]["fingerprint"]
    configured_fp = space["configuredSpace"]["fingerprint"]
    if (not isinstance(active_fp, str) or not active_fp or active_fp != configured_fp
            or space["retrievableDocuments"] < 1):
        raise ValueError("vector space")
    origin, token = ai["JAVA_BACKEND_BASE_URL"], ai["AI_SERVER_TOKEN"]
    site = java_data(origin, "site-catalog", token)
    if not (isinstance(site["blogs"], list) and isinstance(site["projects"], list)
            and (site["profile"] is None or isinstance(site["profile"], dict))):
        raise ValueError("site catalog")
    if not isinstance(java_data(origin, "rebuild/sources", token), list):
        raise ValueError("rebuild sources")


READY = {
    "spring": ("http://127.0.0.1:9333", "/health/ready"),
    "ai": ("http://127.0.0.1:9344", "/internal/v1/health/ready"),
    "web": ("http://127.0.0.1:3000", "/health/ready"),
    "ai-bootstrap": ("http://127.0.0.1:9344", "/internal/v1/health/live"),
    "web-bootstrap": ("http://127.0.0.1:3000", "/health/live"),
}


def main(mode):
    try:
        if mode == "contracts":
            verify(environment(sys.stdin.buffer.read()), environment(Path("/proc/1/environ").read_bytes()))
        else:
            origin, path = READY[mode]
            token = None
            if mode in ("ai", "ai-bootstrap"):
                token = environment(Path("/proc/1/environ").read_bytes())["AI_SERVER_TOKEN"]
            if get(origin, path, token)[0] != 200:
                raise ValueError("readiness")
    except (OSError, ValueError, KeyError, TypeError, AttributeError, http.client.HTTPException):
        raise SystemExit(f"Read-only production check failed ({mode}).") from None


if __name__ == "__main__":
    main(sys.argv[1])
