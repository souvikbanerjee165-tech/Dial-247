import asyncio
import base64
import json
import math
import os
import struct
import sys
import tempfile
import unittest
from pathlib import Path

VOICE_ENGINE_DIR = Path(__file__).resolve().parents[1]
if str(VOICE_ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(VOICE_ENGINE_DIR))

from line_store import LineStore
from mulaw_codec import (
    linear_sample_to_mulaw_byte,
    mulaw8k_b64_to_pcm16k,
    mulaw8k_to_pcm16k,
    pcm_to_mulaw8k,
    pcm_to_mulaw8k_b64,
)


class TestPhase2MediaCodecAndLineStore(unittest.TestCase):
    def test_mulaw_roundtrip_silence_and_sine(self):
        # 80 samples of 1000 Hz sine wave at 8 kHz
        samples_8k = [int(12000 * math.sin(2 * math.pi * 1000 * i / 8000)) for i in range(80)]
        mulaw_in = bytes(linear_sample_to_mulaw_byte(s) for s in samples_8k)

        pcm16k = mulaw8k_to_pcm16k(mulaw_in)
        # 2x upsample * 2 bytes/sample = 4 bytes per input mu-law byte
        self.assertEqual(len(pcm16k), len(mulaw_in) * 4)

        # Downsample back from 16 kHz -> 8 kHz mu-law
        mulaw_out = pcm_to_mulaw8k(pcm16k, sample_rate=16000)
        self.assertEqual(len(mulaw_out), len(mulaw_in))

        # Verify silence encodes stably
        silence_pcm24k = struct.pack("<240h", *([0] * 240))
        b64_out = pcm_to_mulaw8k_b64(silence_pcm24k, sample_rate=24000)
        self.assertEqual(len(base64.b64decode(b64_out)), 80)

    def test_telnyx_base64_bridge(self):
        raw_mulaw = bytes([0xFF] * 160)
        b64_in = base64.b64encode(raw_mulaw).decode("ascii")
        pcm16k = mulaw8k_b64_to_pcm16k(b64_in)
        self.assertEqual(len(pcm16k), 160 * 4)

    def test_sqlite_line_store_persists_across_restart_and_scopes_tenant(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "lines.db")
            store1 = LineStore(db_path=db_path)
            store1.upsert_line({
                "call_id": "call_a1",
                "call_control_id": "ccid_a1",
                "tenant_id": "tenant-a",
                "status": "ringing",
                "started_at": "2026-12-19T12:00:00Z",
                "transcript": "Caller: Hello",
            })
            store1.upsert_line({
                "call_id": "call_b1",
                "call_control_id": "ccid_b1",
                "tenant_id": "tenant-b",
                "status": "in_progress",
                "started_at": "2026-12-19T12:01:00Z",
            })

            # Simulate restart by instantiating a brand new LineStore against same DB
            store2 = LineStore(db_path=db_path)
            self.assertEqual(store2.count(), 2)
            self.assertEqual(len(store2.list_lines(tenant_id="tenant-a")), 1)
            self.assertEqual(len(store2.list_lines(tenant_id="tenant-b")), 1)

            found = store2.find_by_control_id("ccid_a1")
            self.assertIsNotNone(found)
            self.assertEqual(found["call_id"], "call_a1")
            self.assertEqual(found["transcript"], "Caller: Hello")

            popped = store2.pop_line("call_a1")
            self.assertEqual(popped["call_id"], "call_a1")
            self.assertIsNone(store2.get_line("call_a1"))
            self.assertEqual(store2.count(), 1)


if __name__ == "__main__":
    unittest.main()
