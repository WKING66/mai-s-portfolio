"""生产启动前校验部署意图，所有错误只报告字段名。"""
import base64
import binascii
import re
import stat
import subprocess
import sys
from pathlib import Path

FIELDS = """
RELEASE SITE_DB_NAME SITE_DB_USER SITE_DB_PASSWORD AI_DB_NAME AI_DB_USER AI_DB_PASSWORD AI_DB_SCHEMA REDIS_PASSWORD
SPRING_PROFILES_ACTIVE MEDIA_STORAGE MEDIA_DELIVERY_MODE MEDIA_PATH_SECRET MEDIA_OSS_BROWSER_ORIGIN
OSS_ENDPOINT OSS_BUCKET_NAME OSS_KEY_PREFIX OSS_ACCESS_KEY_ID OSS_ACCESS_KEY_SECRET
AI_SERVER_TOKEN SITE_GUIDE_AI_TOKEN CONFIG_ENCRYPTION_KEY NUXT_PUBLIC_SITE_URL ADMIN_ALLOWED_ORIGINS
AUTH_RSA_PRIVATE_KEY_PATH AUTH_RSA_PUBLIC_KEY_PATH TLS_CERT_PATH TLS_KEY_PATH
""".split()
GATEWAY_FIELDS = ("GATEWAY_ALIAS_ORIGIN", "GATEWAY_IPV6")
PATH_FIELDS = [name for name in FIELDS if name.endswith("_PATH")]
ORIGIN = r"https://(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}"
PLACEHOLDER = r"(?:change.?me|replace.?me|example|placeholder|your[_-]|dummy|todo|^secret$|^password$|^<)"


def require(condition, field):
    if not condition:
        raise SystemExit(f"Production preflight failed: {field}")


def read_env(path):
    # 不执行 shell，不允许同名覆盖。限制 Compose 与 DSN 有特殊语义的字符。
    require(stat.S_IMODE(path.stat().st_mode) == 0o600, ".env permissions")
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        key, separator, value = line.partition("=")
        require(separator and key in (*FIELDS, *GATEWAY_FIELDS) and key not in values, ".env field or duplicate")
        values[key] = value
    return values


def validate(values):
    for name in FIELDS:
        value = values.get(name, "")
        require(re.fullmatch(r"[!-~]+", value) and not re.search(r"""[$#'"\\]""", value)
                and not re.search(PLACEHOLDER, value, re.I), name)
    require(values["SPRING_PROFILES_ACTIVE"] == "prod", "SPRING_PROFILES_ACTIVE")
    require(values["MEDIA_STORAGE"] == "oss", "MEDIA_STORAGE")
    require(values["MEDIA_DELIVERY_MODE"] in ("proxy", "direct"), "MEDIA_DELIVERY_MODE")
    require(re.fullmatch("[a-f0-9]{64}", values["MEDIA_PATH_SECRET"]), "MEDIA_PATH_SECRET")
    require(re.fullmatch("[a-f0-9]{40}", values["RELEASE"]), "RELEASE")
    for name in ("AI_DB_SCHEMA", "SITE_DB_NAME", "AI_DB_NAME", "SITE_DB_USER", "AI_DB_USER"):
        require(re.fullmatch("[a-z][a-z0-9_]{0,62}", values[name])
                and not values[name].startswith(("pg_", "template")), name)
    require(len({values["SITE_DB_NAME"], values["AI_DB_NAME"], "postgres"}) == 3, "database names")
    require(len({values["SITE_DB_USER"], values["AI_DB_USER"], "postgres"}) == 3, "database roles")
    passwords = ("SITE_DB_PASSWORD", "AI_DB_PASSWORD", "REDIS_PASSWORD")
    for name in (*passwords, "AI_SERVER_TOKEN", "SITE_GUIDE_AI_TOKEN"):
        require(re.fullmatch("[A-Za-z0-9_-]{32,128}", values[name]), name)
    require(len({values[name] for name in passwords}) == len(passwords), "database/Redis password reuse")
    require(values["AI_SERVER_TOKEN"] == values["SITE_GUIDE_AI_TOKEN"], "internal token pair")
    key = values["CONFIG_ENCRYPTION_KEY"]
    try:
        decoded = base64.b64decode(key, altchars=b"-_", validate=True)
    except binascii.Error:
        decoded = b""
    require(len(decoded) == 32 and base64.urlsafe_b64encode(decoded).decode() == key,
            "CONFIG_ENCRYPTION_KEY")
    for name in ("OSS_ENDPOINT", "NUXT_PUBLIC_SITE_URL", "MEDIA_OSS_BROWSER_ORIGIN"):
        require(re.fullmatch(ORIGIN, values[name]), name)
    validate_gateway(values)
    origins = values["ADMIN_ALLOWED_ORIGINS"].split(",")
    require(all(re.fullmatch(ORIGIN, origin) for origin in origins)
            and values["NUXT_PUBLIC_SITE_URL"] in origins, "ADMIN_ALLOWED_ORIGINS")
    require(re.fullmatch("[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", values["OSS_BUCKET_NAME"]), "OSS_BUCKET_NAME")
    require(re.fullmatch("(?:[A-Za-z0-9_-]+/)+", values["OSS_KEY_PREFIX"]), "OSS_KEY_PREFIX")
    for name in ("OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET"):
        require(re.fullmatch("[A-Za-z0-9_-]{12,128}", values[name]), name)


def validate_gateway(values):
    alias = values.get("GATEWAY_ALIAS_ORIGIN", "")
    require(not alias or (re.fullmatch(ORIGIN, alias) and not re.search(PLACEHOLDER, alias, re.I)
                          and alias != values["NUXT_PUBLIC_SITE_URL"]), "GATEWAY_ALIAS_ORIGIN")
    require(values.get("GATEWAY_IPV6", "off") in ("on", "off"), "GATEWAY_IPV6")


def openssl(*args):
    result = subprocess.run(["openssl", *args], stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=10)
    require(result.returncode == 0, "RSA or TLS key material")
    return result.stdout


def validate_rsa(private, public):
    require(Path(private).read_bytes().startswith(b"-----BEGIN " + b"PRIVATE KEY-----"), "RSA PKCS#8")
    openssl("rsa", "-in", private, "-check", "-noout")
    require(openssl("rsa", "-in", private, "-pubout") ==
            openssl("rsa", "-pubin", "-in", public, "-pubout"), "RSA key pair")

def validate_files(values):
    for name in PATH_FIELDS:
        path = Path(values[name])
        require(re.fullmatch(r"/[A-Za-z0-9_./-]+", values[name]) and path.is_file(), name)
    validate_rsa(values["AUTH_RSA_PRIVATE_KEY_PATH"], values["AUTH_RSA_PUBLIC_KEY_PATH"])
    cert = values["TLS_CERT_PATH"]
    openssl("x509", "-in", cert, "-noout", "-checkend", "86400")
    for origin in (values["NUXT_PUBLIC_SITE_URL"], values.get("GATEWAY_ALIAS_ORIGIN")):
        if origin:
            openssl("verify", "-verify_hostname", origin.removeprefix("https://"), "-untrusted", cert, cert)
    require(openssl("x509", "-in", cert, "-noout", "-pubkey") ==
            openssl("pkey", "-in", values["TLS_KEY_PATH"], "-pubout"), "TLS key pair")


def render_gateway(values):
    # 只替换已校验的 origin、主机名与 PEM 路径，保留 Nginx 自身变量。
    host = values["NUXT_PUBLIC_SITE_URL"].removeprefix("https://")
    alias = values.get("GATEWAY_ALIAS_ORIGIN", "").removeprefix("https://")
    ipv6 = values.get("GATEWAY_IPV6") == "on"
    replacements = {
        "SITE_HOST": host,
        "SERVER_NAMES": " ".join(filter(None, (host, alias))),
        "ALIAS_REDIRECT": f"if ($host = {alias}) {{ return 308 https://{host}$request_uri; }}" if alias else "",
        "IPV6_HTTP": "listen [::]:80 default_server;" if ipv6 else "",
        "IPV6_HTTPS": "listen [::]:443 ssl default_server;" if ipv6 else "",
        "TLS_CERT_PATH": values["TLS_CERT_PATH"],
        "TLS_KEY_PATH": values["TLS_KEY_PATH"],
        "MEDIA_OSS_BROWSER_ORIGIN": values["MEDIA_OSS_BROWSER_ORIGIN"],
    }
    template = (Path(__file__).resolve().parents[1] / "nginx/site.conf.template").read_text(encoding="utf-8")
    return re.sub(r"\$\{([A-Z0-9_]+)\}", lambda match: replacements[match[1]], template)


def main():
    values = read_env(Path(".env"))
    values.setdefault("MEDIA_DELIVERY_MODE", "proxy")
    validate(values)
    validate_files(values)
    if sys.argv[1:] == ["render-gateway"]:
        print(render_gateway(values), end="")
        return
    if sys.argv[1:] == ["export"]:
        public_der = openssl("pkey", "-pubin", "-in", values["AUTH_RSA_PUBLIC_KEY_PATH"], "-outform", "DER")
        values["NUXT_PUBLIC_AUTH_RSA_PUBLIC_KEY"] = base64.b64encode(public_der).decode()
        for name, value in values.items():
            print(f"{name}={value}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError):
        raise SystemExit("Production preflight failed: config or key files") from None
