"""用真实 Nginx 和可观测 HTTP 上游验收网关，运行时只监听临时回环端口。"""
import http.client
import os
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from runtime import CACHE, GATEWAY
from setup_host import render_gateway


NGINX_DIR = Path(__file__).resolve().parents[1] / "nginx"
PUBLIC = "/api/v1/media/public/1/" + "a" * 32
COLD = "/api/v1/media/public/2/" + "b" * 32
MISSING = "/api/v1/media/public/3/" + "c" * 32
PRIVATE = "/api/v1/media/private/1"
OSS = "https://objects.invalid"
SIGNED = OSS + "/image?signature=fixture"
PUBLIC_CC = "public, max-age=604800, s-maxage=2592000"


class Upstream(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.serve()

    def do_HEAD(self):
        self.serve()

    def serve(self):
        self.server.requests.append((self.command, self.path, self.headers))
        status, body, headers = 200, b"original image", {"Cache-Control": PUBLIC_CC}
        if self.path == MISSING:
            status, body = 404, b"missing"
        if self.path == PRIVATE:
            status, body, headers = 403, b"denied", {"Cache-Control": "no-store"}
            if self.headers.get("Cookie") == "auth=owner":
                status, body, headers = 200, b"private image", {"Cache-Control": "private, max-age=86400"}
        if self.server.redirect and self.command == "GET" and self.path in (PUBLIC, COLD, PRIVATE) and status == 200:
            status, body, headers = 302, b"", {"Location": SIGNED, "Cache-Control": "no-store"}
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)


class GatewayTest(unittest.TestCase):
    def start_upstream(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        server.requests, server.redirect = [], False
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        self.gateway = root / "gateway"
        self.cache = root / "cache"
        for directory in (self.gateway, root / "logs", root / "temp"):
            directory.mkdir()
        (self.gateway / "maintenance.html").write_text("maintenance", encoding="utf-8")
        self.spring = self.start_upstream()
        self.web = self.start_upstream()
        with socket.socket() as public, socket.socket() as stage, socket.socket() as http:
            for sock in (public, stage, http):
                sock.bind(("127.0.0.1", 0))
            self.port, self.stage, self.http = (sock.getsockname()[1] for sock in (public, stage, http))

        cert = (root / "cert.pem").as_posix()
        key = (root / "key.pem").as_posix()
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-days", "2", "-subj", "/CN=localhost",
                        "-addext", "subjectAltName=DNS:localhost,DNS:www.localhost",
                        "-out", cert, "-keyout", key], check=True, capture_output=True)
        site = render_gateway({
            "SITE_HOST": "localhost", "SITE_ALIAS": "www.localhost",
            "IPV6": "0", "TLS_CERT": cert, "TLS_KEY": key,
        })
        # 只改端口和运行目录，保留生产的规范域名、代理与真实 TLS 路由。
        site = (site.replace("listen 80;", f"listen 127.0.0.1:{self.http};")
                .replace("listen 443 ssl;", f"listen 127.0.0.1:{self.port} ssl;")
                .replace("8443", str(self.stage))
                .replace("/var/log/nginx/mai-portfolio.access.log", "logs/access.log")
                .replace("error_log /dev/null;", "error_log logs/error.log;"))
        path = root / "nginx.conf"
        path.write_text("daemon off;\nmaster_process off;\nevents {}\nhttp {\n" +
                        self.sandbox_config(site) + "\n}\n", encoding="utf-8")
        command = [os.environ.get("NGINX_BIN", "nginx"), "-p", root.as_posix() + "/", "-c", path.as_posix()]
        subprocess.run(command + ["-t"], check=True)
        process = subprocess.Popen(command)
        self.addCleanup(self.stop_nginx, process)
        self.tls = ssl.create_default_context(cafile=cert)
        for _ in range(30):
            try:
                self.request("/")
                break
            except OSError:
                time.sleep(0.1)
        else:
            self.fail("Nginx did not start")

    def sandbox_config(self, config):
        return (config.replace(str(GATEWAY), self.gateway.as_posix())
                .replace(str(CACHE), self.cache.as_posix())
                .replace("127.0.0.1:9333", f"127.0.0.1:{self.spring.server_port}")
                .replace("127.0.0.1:3000", f"127.0.0.1:{self.web.server_port}"))

    @staticmethod
    def stop_nginx(process):
        process.terminate()
        process.wait(timeout=5)

    def request(self, path, method="GET", headers=None, *, port=None, source_address=None):
        if port == self.http:
            connection = http.client.HTTPConnection("localhost", port, timeout=5)
        else:
            connection = http.client.HTTPSConnection(
                "localhost", port or self.port, context=self.tls, timeout=5, source_address=source_address,
            )
        try:
            connection.request(method, path, headers=headers or {})
            response = connection.getresponse()
            return response.status, dict((k.lower(), v) for k, v in response.getheaders()), response.read()
        finally:
            connection.close()

    def test_maintenance_and_public_health(self):
        self.assertEqual(self.request("/")[0::2], (503, b"maintenance"))
        self.assertEqual(self.request(PUBLIC)[0], 503)
        self.assertEqual(self.request("/healthz")[0::2], (503, b'{"status":"unavailable"}'))
        self.assertEqual(self.request("/internal/v1/secret")[0], 404)
        self.assertEqual(self.spring.requests, [])
        (self.gateway / "live").touch()
        self.assertEqual(self.request("/healthz")[0::2], (200, b'{"status":"ok"}'))

    def test_local_health_probes_can_reopen_immediately(self):
        live = self.gateway / "live"
        healthy = (200, b'{"status":"ok"}')
        unavailable = (503, b'{"status":"unavailable"}')

        # 发版先验证候选，再复验候选及公网。紧接着关门并重新开放。
        self.assertEqual(self.request("/healthz", port=self.stage)[0::2], healthy)
        self.assertEqual(self.request("/healthz", port=self.stage)[0::2], healthy)
        live.touch()
        self.assertEqual(self.request("/healthz")[0::2], healthy)
        live.unlink()
        self.assertEqual(self.request("/healthz")[0::2], unavailable)
        self.assertEqual(self.request("/healthz", port=self.stage)[0::2], healthy)
        live.touch()
        self.assertEqual(self.request("/healthz")[0::2], healthy)

    def test_public_health_limits_non_operational_sources(self):
        (self.gateway / "live").touch()
        # 使用另一真实 TCP 源地址模拟外部客户端。伪造转发头也不能取得运维豁免。
        source = ("127.0.0.2", 0)
        headers = {"X-Forwarded-For": "127.0.0.1", "X-Real-IP": "127.0.0.1"}
        responses = [self.request("/healthz", headers=headers, source_address=source)[0::2] for _ in range(5)]
        self.assertEqual(responses[:4], [(200, b'{"status":"ok"}')] * 4)
        self.assertEqual(responses[4], (503, b'{"status":"unavailable"}'))
        self.assertEqual(self.request("/healthz")[0::2], (200, b'{"status":"ok"}'))

    def test_dual_domain_redirect_and_isolated_acceptance(self):
        for port, host in ((self.port, "www.localhost"), (self.http, "www.localhost"),
                           (self.http, "localhost")):
            status, headers, _ = self.request("/path?q=1", headers={"Host": host}, port=port)
            self.assertEqual((status, headers["location"]), (308, "https://localhost/path?q=1"))
            if port == self.port:
                self.assert_security_headers(headers)
        self.assertEqual(self.request("/", headers={"X-Forwarded-Port": str(self.stage)})[0], 503)
        self.assertEqual(self.request("/", port=self.stage)[0], 200)
        self.assertEqual(self.request("/internal", port=self.stage)[0], 404)
        self.assertEqual(self.request("/healthz", port=self.stage)[0], 200)

    def assert_security_headers(self, headers):
        self.assertEqual(headers["strict-transport-security"], "max-age=31536000")
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertEqual(headers["referrer-policy"], "strict-origin-when-cross-origin")
        self.assertEqual(headers["x-frame-options"], "DENY")
        self.assertEqual(headers["content-security-policy"],
                         "img-src 'self' data: blob: https:; media-src 'self' blob:; "
                         "connect-src 'self'; frame-ancestors 'none'")

    def test_security_headers_across_statuses_and_locations(self):
        for path, code in (("/", 503), (PUBLIC, 503), ("/healthz", 503), ("/internal", 404)):
            status, headers, _ = self.request(path)
            self.assertEqual(status, code)
            self.assert_security_headers(headers)
        (self.gateway / "live").touch()
        for path, code in (("/", 200), ("/healthz", 200), (PRIVATE, 403), (PUBLIC, 200), (PUBLIC, 200),
                           (MISSING, 404), ("/api/_nuxt_icon/fixture", 200)):
            status, headers, _ = self.request(path)
            self.assertEqual(status, code)
            self.assert_security_headers(headers)

    def test_public_cache_only_populated_by_good_get(self):
        (self.gateway / "live").touch()
        status, headers, body = self.request(PUBLIC, headers={"Cookie": "auth=owner", "Authorization": "Bearer fixture"})
        self.assertEqual((status, headers["cache-control"], body), (200, PUBLIC_CC, b"original image"))
        self.assertEqual(self.request(PUBLIC)[0::2], (200, body))
        self.assertEqual(self.request(PUBLIC, method="HEAD")[0::2], (200, b""))
        self.assertEqual(len(self.spring.requests), 1)
        self.assertNotIn("Cookie", self.spring.requests[0][2])
        self.assertNotIn("Authorization", self.spring.requests[0][2])
        self.assertEqual(len(list(self.cache.glob("?/??/*"))), 1)

        self.spring.redirect = True
        for _ in range(2):
            status, headers, body = self.request(COLD)
            self.assertEqual((status, headers["location"], headers["cache-control"], body),
                             (302, SIGNED, "no-store", b""))
        self.assertEqual(self.request(COLD, method="HEAD")[0::2], (200, b""))
        self.assertEqual(self.spring.requests[-1][0], "HEAD")
        self.assertEqual(len(list(self.cache.glob("?/??/*"))), 1)
        self.spring.redirect = False
        self.assertEqual(self.request(COLD)[0], 200)
        self.assertEqual(self.request(COLD)[0], 200)
        self.assertEqual(sum(path == COLD for _, path, _ in self.spring.requests), 4)

    def test_rate_limit_and_json_bypass(self):
        (self.gateway / "live").touch()
        for _ in range(2):
            self.assertEqual(self.request("/api/v1/blogs")[0], 200)
        self.assertEqual(len(self.spring.requests), 2)
        with ThreadPoolExecutor(max_workers=16) as workers:
            responses = list(workers.map(self.request, [PUBLIC] * 100))
        limited = [headers for status, headers, _ in responses if status == 429]
        self.assertTrue(limited)
        self.assertTrue(all(headers["cache-control"] == "no-store" for headers in limited))
        self.assertEqual(len(self.spring.requests), 3)

    def test_private_authorization_and_media_rejections(self):
        (self.gateway / "live").touch()
        owner = {"Cookie": "auth=owner"}
        for _ in range(2):
            self.assertEqual(self.request(PRIVATE)[0], 403)
            status, headers, body = self.request(PRIVATE, headers=owner)
            self.assertEqual((status, headers["cache-control"], body), (200, "private, max-age=86400", b"private image"))
            self.assertEqual(headers["vary"], "Cookie")
        self.assertEqual(len(self.spring.requests), 4)
        self.spring.redirect = True
        self.assertEqual(self.request(PRIVATE, headers=owner)[1]["location"], SIGNED)
        self.assertEqual(self.request(PRIVATE)[0], 403)

        for path in (PUBLIC + "?ignored=1", PUBLIC.replace("/1/", "/01/"), PRIVATE + "?x=1"):
            status, headers, _ = self.request(path)
            self.assertEqual((status, headers["cache-control"]), (404, "no-store"))
        status, headers, _ = self.request(PUBLIC, method="POST")
        self.assertEqual((status, headers["allow"]), (405, "GET, HEAD"))
        self.assertEqual(len(self.spring.requests), 6)
        for _ in range(2):
            status, headers, _ = self.request(MISSING)
            self.assertEqual((status, headers["cache-control"]), (404, "no-store"))
        self.assertEqual(len(self.spring.requests), 8)


if __name__ == "__main__":
    unittest.main()
