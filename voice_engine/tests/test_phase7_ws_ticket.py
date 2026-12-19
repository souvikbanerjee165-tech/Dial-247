import base64
import hashlib
import hmac
import json
import sys
import time
import unittest
from pathlib import Path

VOICE_ENGINE_DIR = Path(__file__).resolve().parents[1]
if str(VOICE_ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(VOICE_ENGINE_DIR))

import main as ve_main


def make_ticket(secret: str, tenant_id: str, exp: int) -> str:
    payload = base64.urlsafe_b64encode(json.dumps({"t": tenant_id, "e": exp}).encode("utf-8")).decode("ascii").rstrip("=")
    sig = hmac.new(secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{payload}.{sig}"


class TestPhase7WsTicket(unittest.TestCase):
    def setUp(self):
        self._orig_secret = ve_main.INTERNAL_SECRET
        self._orig_strict = ve_main.STRICT_INTERNAL_AUTH
        ve_main.INTERNAL_SECRET = "unit-test-shared-secret-xyz"
        ve_main.STRICT_INTERNAL_AUTH = True

    def tearDown(self):
        ve_main.INTERNAL_SECRET = self._orig_secret
        ve_main.STRICT_INTERNAL_AUTH = self._orig_strict

    def test_valid_ticket_passes_and_binds_tenant(self):
        now = int(time.time())
        tk = make_ticket(ve_main.INTERNAL_SECRET, "tenant-a", now + 60)
        ok, tenant = ve_main.verify_ws_ticket(tk, tenant_id="tenant-a", now_ts=now)
        self.assertTrue(ok)
        self.assertEqual(tenant, "tenant-a")

    def test_wrong_tenant_rejected(self):
        now = int(time.time())
        tk = make_ticket(ve_main.INTERNAL_SECRET, "tenant-a", now + 60)
        ok, _ = ve_main.verify_ws_ticket(tk, tenant_id="tenant-b", now_ts=now)
        self.assertFalse(ok)

    def test_expired_ticket_rejected(self):
        now = int(time.time())
        tk = make_ticket(ve_main.INTERNAL_SECRET, "tenant-a", now - 5)
        ok, _ = ve_main.verify_ws_ticket(tk, tenant_id="tenant-a", now_ts=now)
        self.assertFalse(ok)

    def test_tampered_signature_rejected(self):
        now = int(time.time())
        tk = make_ticket("wrong-secret", "tenant-a", now + 60)
        ok, _ = ve_main.verify_ws_ticket(tk, tenant_id="tenant-a", now_ts=now)
        self.assertFalse(ok)


if __name__ == "__main__":
    unittest.main()
