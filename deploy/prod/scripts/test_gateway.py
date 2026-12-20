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

from config import render_gateway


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
        if self.server.redirect and self.command == "GET" and self.path in (PUBLIC, PRIVATE) and status == 200:
            status, body, headers = 302, b"", {"Location": SIGNED, "Cache-Control": "no-store"}
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("X-Content-Type-Options", "nosniff")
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
        for directory in (self.gateway, root / "logs", root / "mai-media", root / "temp"):
            directory.mkdir()
        (self.gateway / "maintenance.html").write_text("maintenance", encoding="utf-8")
        self.spring = self.start_upstream()
        self.web = self.start_upstream()
        with socket.socket() as socket_probe:
            socket_probe.bind(("127.0.0.1", 0))
            self.port = socket_probe.getsockname()[1]

        cert = (root / "cert.pem").as_posix()
        key = (root / "key.pem").as_posix()
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
                        "-out", cert, "-keyout", key], check=True, capture_output=True)
        for fragment in NGINX_DIR.glob("media-*.conf"):
            config = self.sandbox_config(fragment.read_text(encoding="utf-8"))
            (root / "mai-media" / fragment.name).write_text(config, encoding="utf-8")
        site = render_gateway({"NUXT_PUBLIC_SITE_URL": "https://localhost",
                               "TLS_CERT_PATH": cert, "TLS_KEY_PATH": key, "MEDIA_OSS_BROWSER_ORIGIN": OSS,
                               "GATEWAY_ALIAS_ORIGIN": "https://alias.invalid", "GATEWAY_IPV6": "on"})
        # 保持生产 TLS server 的 location 指令，替换监听端口、日志和运行路径。
        start = site.index("server {")
        end = site.index("server {", start + 1)
        site = site[:start] + site[end:]
        site = site.replace("listen 443 ssl", f"listen 127.0.0.1:{self.port} ssl")
        site = site.replace("listen [::]:443 ssl", f"listen [::1]:{self.port} ssl")
        site = site.replace("/var/log/nginx/mai-portfolio.access.log", "logs/access.log")
        site = site.replace("error_log /dev/null;", "error_log logs/error.log;")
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
        return (config.replace("/srv/mai-portfolio/gateway", self.gateway.as_posix())
                .replace("/var/cache/mai-media", self.cache.as_posix())
                .replace("127.0.0.1:9333", f"127.0.0.1:{self.spring.server_port}")
                .replace("127.0.0.1:3000", f"127.0.0.1:{self.web.server_port}"))

    @staticmethod
    def stop_nginx(process):
        process.terminate()
        process.wait(timeout=5)

    def request(self, path, method="GET", headers=None):
        connection = http.client.HTTPSConnection("localhost", self.port, context=self.tls, timeout=5)
        try:
            connection.request(method, path, headers=headers or {})
            response = connection.getresponse()
            return response.status, response.headers, response.read()
        finally:
            connection.close()

    def test_maintenance_and_public_health(self):
        self.assertEqual(self.request("/")[0::2], (503, b"maintenance"))
        self.assertEqual(self.request(PUBLIC)[0], 503)
        self.assertEqual(self.request("/healthz")[0::2], (503, b'{"status":"unavailable"}'))
        self.assertEqual(self.request("/internal/v1/secret")[0], 404)
        self.assertEqual(self.spring.requests, [])
        (self.gateway / "live").touch()
        self.assertIn(OSS, self.request("/")[1]["content-security-policy"])
        self.assertEqual(self.request("/healthz")[0::2], (200, b'{"status":"ok"}'))

    def test_https_security_headers_including_location_overrides(self):
        expected = {
            "strict-transport-security": "max-age=31536000",
            "x-content-type-options": "nosniff",
            "referrer-policy": "strict-origin-when-cross-origin",
        }

        def check(path, expected_status):
            status, headers, _ = self.request(path)
            self.assertEqual(status, expected_status)
            self.assertEqual({name: headers.get_all(name) for name in expected},
                             {name: [value] for name, value in expected.items()})

        check("/", 503)
        check("/healthz", 503)
        check("/health/ready", 404)
        (self.gateway / "live").touch()
        for path, status in (("/", 200), ("/healthz", 200), (PUBLIC, 200), (PRIVATE, 403)):
            with self.subTest(path=path):
                check(path, status)

    def test_alias_redirect_and_http2_negotiation(self):
        status, headers, _ = self.request("/blog?tag=test", headers={"Host": "alias.invalid"})
        self.assertEqual((status, headers["location"]), (308, "https://localhost/blog?tag=test"))
        self.assertEqual(self.web.requests, [])
        self.tls.set_alpn_protocols(["h2"])
        for host in ("127.0.0.1", "::1"):
            with self.subTest(host=host):
                with socket.create_connection((host, self.port), timeout=5) as connection:
                    with self.tls.wrap_socket(connection, server_hostname="localhost") as secured:
                        self.assertEqual(secured.selected_alpn_protocol(), "h2")

    def test_image_csp_allows_external_https_in_both_media_modes(self):
        (self.gateway / "live").touch()
        for mode in ("proxy", "direct"):
            with self.subTest(mode=mode):
                if mode == "direct":
                    (self.gateway / "media-direct").touch()
                status, headers, _ = self.request("/")
                self.assertEqual(status, 200)
                self.assertEqual(
                    headers["content-security-policy"],
                    f"img-src 'self' data: blob: https:; media-src 'self' blob: {OSS}; connect-src 'self' {OSS}",
                )

    def test_public_cache_and_direct_switch(self):
        (self.gateway / "live").touch()
        status, headers, body = self.request(PUBLIC, headers={"Cookie": "auth=owner", "Authorization": "Bearer fixture"})
        self.assertEqual((status, headers["cache-control"], body), (200, PUBLIC_CC, b"original image"))
        self.assertEqual(self.request(PUBLIC)[0::2], (200, body))
        self.assertEqual(self.request(PUBLIC, method="HEAD")[0::2], (200, b""))
        self.assertEqual(len(self.spring.requests), 1)
        self.assertNotIn("Cookie", self.spring.requests[0][2])
        self.assertNotIn("Authorization", self.spring.requests[0][2])
        self.assertEqual(len(list(self.cache.glob("?/??/*"))), 1)

        marker = self.gateway / "media-direct"
        marker.touch()
        self.spring.redirect = True
        status, headers, body = self.request(PUBLIC)
        self.assertEqual((status, headers["location"], headers["cache-control"], body),
                         (302, SIGNED, "no-store", b""))
        self.assertEqual(self.request(PUBLIC, method="HEAD")[0::2], (200, b""))
        self.assertEqual(self.spring.requests[-1][0], "HEAD")
        # 先把 Java 切回 proxy，网关旁路期间的 200 也不能填充缓存。
        self.spring.redirect = False
        self.assertEqual(self.request(COLD)[0], 200)
        marker.unlink()
        self.assertEqual(self.request(COLD)[0], 200)
        self.assertEqual(sum(path == COLD for _, path, _ in self.spring.requests), 2)
        self.assertEqual(self.request(PUBLIC)[0], 200)
        self.assertEqual(sum(path == PUBLIC for _, path, _ in self.spring.requests), 3)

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
