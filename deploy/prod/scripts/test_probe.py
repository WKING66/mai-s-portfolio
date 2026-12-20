import unittest
from unittest.mock import patch

import probe


class ChatCapacityProbeTest(unittest.TestCase):
    def setUp(self):
        self.java = {"SITE_GUIDE_CHAT_STREAMS_MAX_NEW": "12", "SITE_GUIDE_CHAT_STREAMS_RESUME_RESERVE": "4"}
        self.ai = {"EXECUTION_CONCURRENCY": "12", "EXECUTION_QUEUE_LIMIT": "4"}

    def test_accepts_production_capacity(self):
        probe.verify_capacity(self.java, self.ai)

    def test_rejects_missing_or_changed_values_before_http_checks(self):
        for environment in (self.java, self.ai):
            for key, expected in environment.copy().items():
                with self.subTest(key=key, state="missing"):
                    del environment[key]
                    self.assert_rejected()
                with self.subTest(key=key, state="changed"):
                    environment[key] = "1"
                    self.assert_rejected()
                environment[key] = expected

    def test_rejects_bootstrap_ai_environment_before_http_checks(self):
        with patch.object(probe, "get") as get:
            with self.assertRaisesRegex(ValueError, "AI production environment"):
                probe.verify(self.java, dict(self.ai, AI_ENVIRONMENT="test"))
            get.assert_not_called()

    def assert_rejected(self):
        with patch.object(probe, "get") as get:
            with self.assertRaisesRegex(SystemExit, r"failed \(chat capacity\)"):
                probe.verify(self.java, self.ai)
            get.assert_not_called()
