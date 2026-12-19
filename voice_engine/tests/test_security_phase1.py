import os
import sys
import unittest
from pathlib import Path

VOICE_ENGINE_DIR = Path(__file__).resolve().parents[1]
if str(VOICE_ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(VOICE_ENGINE_DIR))

from business_guardrails import business_guard
from india_caller_persona import IndiaCallerPersona
from security import verify_telnyx_webhook
from voice_dialer import clean_phone_e164


class TestPhase1SecurityAndIndiaNormalization(unittest.TestCase):
    def tearDown(self):
        for k in ("NODE_ENV", "APP_ENV", "STRICT_WEBHOOK_VERIFY", "TELNYX_PUBLIC_KEY"):
            os.environ.pop(k, None)

    def test_india_phone_e164_normalization(self):
        self.assertEqual(clean_phone_e164("9876543210"), "+919876543210")
        self.assertEqual(clean_phone_e164("09876543210"), "+919876543210")
        self.assertEqual(clean_phone_e164("919876543210"), "+919876543210")
        self.assertEqual(clean_phone_e164("+91 98765 43210"), "+919876543210")
        self.assertEqual(clean_phone_e164("+14155550199"), "+14155550199")
        self.assertEqual(clean_phone_e164(""), "")

    def test_business_guardrails_mask_india_pii(self):
        raw = "My Aadhaar is 1234 5678 9012, PAN is ABCDE1234F, card 4111-1111-1111-1111"
        masked = business_guard.mask_sensitive(raw)
        self.assertNotIn("1234 5678 9012", masked)
        self.assertNotIn("ABCDE1234F", masked)
        self.assertNotIn("4111-1111-1111-1111", masked)
        self.assertIn("[MASKED_ID]", masked)
        self.assertIn("[MASKED_PAN]", masked)
        self.assertIn("[MASKED_CARD]", masked)

    def test_verify_telnyx_webhook_fails_closed_in_production(self):
        os.environ["NODE_ENV"] = "production"
        ok, reason = verify_telnyx_webhook({}, b'{"data":{}}')
        self.assertFalse(ok)
        self.assertTrue(len(reason) > 0)

    def test_verify_telnyx_webhook_fails_closed_when_strict(self):
        os.environ["STRICT_WEBHOOK_VERIFY"] = "true"
        ok, reason = verify_telnyx_webhook({"telnyx-timestamp": "1700000000"}, b"{}")
        self.assertFalse(ok)
        self.assertTrue(len(reason) > 0)

    def test_india_caller_persona_prompt(self):
        prompt = IndiaCallerPersona.get_system_prompt(business_name="Acme India", agent_name="Riya")
        self.assertIn("Acme India", prompt)
        self.assertIn("Riya", prompt)
        self.assertIn("IST", prompt)


if __name__ == "__main__":
    unittest.main()
