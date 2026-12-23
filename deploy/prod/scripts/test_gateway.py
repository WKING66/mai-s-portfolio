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

from runtime import CACHE, GATEWAY, PAGE_CACHE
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

    do_POST = do_PATCH = do_PUT = do_GET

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
        if hasattr(self.server, "page"):
            status, body, headers = self.server.page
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
        # 仅过期测试同步缩短授信值与 TTL，其余测试直接使用生产 480 秒配置。
        if self._testMethodName == "test_page_expiry":
            site = site.replace('"480"   0;', '"1"   0;')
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
                .replace(str(PAGE_CACHE), (self.gateway.parent / "pages").as_posix())
                .replace(str(CACHE), self.cache.as_posix())
                .replace("127.0.0.1:9333", f"127.0.0.1:{self.spring.server_port}")
                .replace("127.0.0.1:3000", f"127.0.0.1:{self.web.server_port}"))

    @staticmethod
    def stop_nginx(process):
        process.terminate()
        process.wait(timeout=5)

    def request(self, path, method="GET", headers=None, *, port=None, source_address=None, body=None):
        if port == self.http:
            connection = http.client.HTTPConnection("localhost", port, timeout=5)
        else:
            connection = http.client.HTTPSConnection(
                "localhost", port or self.port, context=self.tls, timeout=5, source_address=source_address,
            )
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            return response.status, dict((k.lower(), v) for k, v in response.getheaders()), response.read()
        finally:
            connection.close()

    def serve_page(self, **headers):
        (self.gateway / "live").touch()
        self.web.page = (200, b"page", {"X-Accel-Expires": "480", "ETag": 'W/"v1"',
                                        "Cache-Control": "public, no-cache"} | headers)

    def test_page_hits_and_revalidation(self):
        self.serve_page()
        for path in ("/", "/blog", "/projects", "/blog/valid-slug-1"):
            before = len(self.web.requests)
            self.request(path, "HEAD")
            self.assertEqual(self.web.requests[-1][0], "HEAD")
            for cookie in ("portfolio-theme=dark", "portfolio-theme=light", ""):
                status, headers, body = self.request(path, headers={"Cookie": cookie, "X-Mai-Page-Bypass": "1"})
                self.assertEqual((status, body, headers["etag"]), (200, b"page", 'W/"v1"'))
                self.assertNotIn("x-accel-expires", headers)
                self.assert_security_headers(headers)
            upstream = self.web.requests[-1][2]
            self.assertEqual(upstream["X-Mai-Page-Bypass"], "0")
            for name in ("Cookie", "Authorization", "Accept-Encoding"):
                self.assertNotIn(name, upstream)
            self.assertEqual(self.request(path, "HEAD")[0::2], (200, b""))
            for encoding in ("gzip", "gzip, deflate, br, zstd"):
                status, headers, body = self.request(path, headers={
                    "If-None-Match": 'W/"v1"', "Accept-Encoding": encoding})
                self.assertEqual((status, body), (304, b""))
                self.assert_security_headers(headers)
            self.assertEqual(len(self.web.requests), before + 2)

    def test_page_bypass(self):
        self.serve_page()
        self.request("/")
        for headers in ({"Cookie": "portfolio_session=s1"}, {"Cookie": "unknown=1"},
                        {"Cookie": "Portfolio-Theme=dark"},
                        {"Cookie": "portfolio-theme=dark; portfolio_session=s1"}, {"Authorization": "Bearer t"}):
            self.assert_bypass("/", headers)
        for path in ("/blog?", "/blog?page=2", "/blog/", "/blog/Upper", "/blog/a--b", "/blog/%61",
                     "/blog/" + "a" * 161):
            self.assert_bypass(path, {})
        self.assert_bypass("/admin/profile", {}, port=self.stage)
        (self.gateway / "page-cache-bypass").touch()
        self.assert_bypass("/", {"Cookie": "portfolio-theme=dark"})

    def assert_bypass(self, path, headers, *, port=None):
        before = len(self.web.requests)
        for _ in range(2):
            self.assertEqual(self.request(path, headers=headers | {"X-Mai-Page-Bypass": "0"}, port=port)[0], 200)
            upstream = self.web.requests[-1][2]
            self.assertEqual(upstream["X-Mai-Page-Bypass"], "1", path)
            for key, value in headers.items():
                self.assertEqual(upstream[key], value)
        self.assertEqual(len(self.web.requests), before + 2)

    def test_management_requires_tunnel_listener(self):
        self.serve_page()
        headers = {"X-Forwarded-Port": str(self.stage), "Forwarded": "host=localhost:8443"}
        blocked = (
            ("GET", "/admin"), ("GET", "/admin/profile"),
            ("GET", "/api/v1/admin/agent/settings/protection"), ("GET", "/api/v1/admin/knowledge"),
            ("GET", "/api/v1/tags"), ("GET", "/api/v1/admin"), ("PATCH", "/api/v1/profile"),
            ("GET", "/api/v1/projects/42"), ("GET", "/api/v1/blogs/42"), ("POST", "/api/v1/projects"),
            ("GET", "/api/v1/projects?view=MANAGE"), ("GET", "/api/v1/blogs?view=MANAGE"),
            ("GET", "/api/v1/blogs/imports"), ("PATCH", "/api/v1/account/42/access"),
            ("GET", "/api/v1/blogs/42/export?view=MANAGE"),
        )
        for method, path in blocked:
            with self.subTest(method=method, path=path):
                before = len(self.spring.requests) + len(self.web.requests)
                self.assertEqual(self.request(path, method, headers)[0], 404)
                self.assertEqual(len(self.spring.requests) + len(self.web.requests), before)
                self.assertEqual(self.request(path, method, port=self.stage)[0], 200)

    def test_public_actions(self):
        self.serve_page()
        for method, path in (
            ("GET", "/login"), ("GET", "/register"), ("GET", "/account"),
            ("POST", "/api/v1/auth/register"), ("POST", "/api/v1/auth/login"), ("PUT", "/api/v1/account/avatar"),
            ("GET", "/api/v1/profile"), ("GET", "/api/v1/projects?page=1&view=PUBLIC"),
            ("GET", "/api/v1/blogs?view=PUBLIC&keyword=hello%20world"),
            ("GET", "/api/v1/blogs/meta?slugs=first&slugs=second"),
            ("GET", "/api/v1/blogs/42/export?view=PUBLIC&includeResources=true"),
            ("POST", "/api/v1/blogs/by-slug/example/views"),
        ):
            with self.subTest(method=method, path=path):
                self.assertEqual(self.request(path, method)[0], 200)

    def test_public_management_view_is_blocked_for_all_shared_content_reads(self):
        self.serve_page()
        for path in ("/api/v1/profile", "/api/v1/projects", "/api/v1/blogs", "/api/v1/blogs/meta",
                     "/api/v1/blogs/by-slug/example", "/api/v1/blogs/42/export"):
            for method in ("GET", "HEAD"):
                with self.subTest(path=path, method=method):
                    before = len(self.spring.requests)
                    self.assertEqual(self.request(path + "?view=MANAGE", method)[0], 404)
                    self.assertEqual(len(self.spring.requests), before)
                    self.assertEqual(self.request(path + "?view=MANAGE", method, port=self.stage)[0], 200)
                    self.assertEqual(self.request(path + "?view=PUBLIC", method)[0], 200)

    def test_public_json_reads_require_an_empty_request_and_public_query(self):
        self.serve_page()
        path = "/api/v1/blogs"
        media_types = ("application/json", "application/json; charset=UTF-8")
        for method in ("GET", "HEAD"):
            for content_type in media_types:
                headers = {"Content-Type": content_type, "Content-Length": "0"}
                with self.subTest(method=method, content_type=content_type):
                    self.assertEqual(self.request(path + "?view=PUBLIC", method, headers)[0], 200)
                    self.assertEqual(self.request(path, method, {"Content-Type": content_type})[0], 200)
                    before = len(self.spring.requests)
                    self.assertEqual(self.request(path, method, {"Content-Type": content_type}, body=b"{}")[0], 404)
                    self.assertEqual(self.request(path + "?view=MANAGE", method, headers)[0], 404)
                    self.assertEqual(len(self.spring.requests), before)
            for content_type in ("application/x-www-form-urlencoded", "multipart/form-data"):
                before = len(self.spring.requests)
                self.assertEqual(self.request(path + "?view=PUBLIC", method,
                                              {"Content-Type": content_type})[0], 404)
                self.assertEqual(len(self.spring.requests), before)

    def test_page_grant_and_static_isolation(self):
        for value in ({"Set-Cookie": "id=1"}, {"X-Accel-Expires": "0"}, {"X-Accel-Expires": "1"}):
            self.serve_page(**value)
            before = len(self.web.requests)
            self.request("/")
            self.request("/")
            self.assertEqual(len(self.web.requests), before + 2)
        self.serve_page(**{"Cache-Control": "public, max-age=31536000, immutable"})
        for _ in range(2):
            status, headers, _ = self.request("/_nuxt/main.js")
            self.assertEqual(status, 200)
            self.assertIn("immutable", headers["cache-control"])
            self.assert_security_headers(headers)
        self.assertEqual(len(self.web.requests), 8)
        self.request("/")
        (self.gateway / "live").unlink()
        self.assertEqual(self.request("/")[0::2], (503, b"maintenance"))
        self.assertEqual(self.request("/_nuxt/main.js")[0], 503)

    def test_release_switch_bypasses_existing_page_cache_on_both_listeners(self):
        self.serve_page()
        self.assertEqual(self.request("/")[0::2], (200, b"page"))
        self.assertEqual(len(self.web.requests), 1)
        (self.gateway / "release-switch").touch()
        self.web.page = (200, b"new page", {"X-Accel-Expires": "480"})
        for port in (self.port, self.stage):
            self.assertEqual(self.request("/", port=port)[0::2], (200, b"new page"))
            self.assertEqual(self.request("/", port=port)[0::2], (200, b"new page"))
        self.assertEqual(len(self.web.requests), 5)
        self.assertEqual(self.request("/_mai-release-switch", port=self.port)[0], 404)
        self.assertEqual(self.request("/_mai-release-switch", port=self.stage)[0], 204)

    def test_page_expiry(self):
        self.serve_page(**{"X-Accel-Expires": "1"})
        for code in (403, 404, 429, 502):
            self.request(f"/blog/p{code}")
        time.sleep(2.1)
        for code in (403, 404, 429, 502):
            self.web.page = (code, b"error", {})
            status, headers, body = self.request(f"/blog/p{code}")
            self.assertEqual((status, body), (200, b"page") if code == 502 else (code, b"error"))
            self.assert_security_headers(headers)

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
