import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from config import render_gateway, validate_files, validate_gateway


class GatewayConfigTest(unittest.TestCase):
    def test_optional_gateway_settings(self):
        values = {"NUXT_PUBLIC_SITE_URL": "https://site.invalid",
                  "TLS_CERT_PATH": "/tls/cert.pem", "TLS_KEY_PATH": "/tls/key.pem",
                  "MEDIA_OSS_BROWSER_ORIGIN": "https://objects.invalid"}
        validate_gateway(values)
        default = render_gateway(values)
        self.assertIn("server_name site.invalid;", default)
        self.assertNotIn("listen [::]", default)
        values.update(GATEWAY_ALIAS_ORIGIN="https://alias.invalid", GATEWAY_IPV6="on")
        validate_gateway(values)
        dual = render_gateway(values)
        self.assertIn("server_name site.invalid alias.invalid;", dual)
        self.assertIn("listen [::]:80 default_server;", dual)
        self.assertIn("listen [::]:443 ssl default_server;", dual)
        for key, invalid in (("GATEWAY_ALIAS_ORIGIN", "http://alias.invalid"),
                             ("GATEWAY_ALIAS_ORIGIN", "https://site.invalid"),
                             ("GATEWAY_ALIAS_ORIGIN", "https://alias.invalid/path"),
                             ("GATEWAY_IPV6", "yes")):
            with self.subTest(key=key, value=invalid):
                with self.assertRaisesRegex(SystemExit, key):
                    validate_gateway(dict(values, **{key: invalid}))

    def test_tls_certificate_must_cover_both_origins(self):
        with tempfile.TemporaryDirectory() as directory:
            cert, key, public = [Path(directory) / name for name in ("cert.pem", "key.pem", "public.pem")]
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3",
                            "-subj", "/CN=site.invalid", "-addext",
                            "subjectAltName=DNS:site.invalid,DNS:alias.invalid",
                            "-out", cert, "-keyout", key], check=True, capture_output=True)
            subprocess.run(["openssl", "pkey", "-in", key, "-pubout", "-out", public],
                           check=True, capture_output=True)
            values = {"NUXT_PUBLIC_SITE_URL": "https://site.invalid", "GATEWAY_ALIAS_ORIGIN": "https://alias.invalid",
                      "TLS_CERT_PATH": str(cert), "TLS_KEY_PATH": str(key),
                      "AUTH_RSA_PRIVATE_KEY_PATH": str(key), "AUTH_RSA_PUBLIC_KEY_PATH": str(public)}
            with patch.dict(os.environ, {"SSL_CERT_FILE": str(cert)}):
                validate_files(values)
                with self.assertRaisesRegex(SystemExit, "RSA or TLS key material"):
                    validate_files(dict(values, GATEWAY_ALIAS_ORIGIN="https://missing.invalid"))
