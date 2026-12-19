"""
Pure-Python ITU-T G.711 mu-law (PCMU, 8 kHz) <-> Linear PCM (16 kHz / 24 kHz) codec.
Zero external dependencies (works on Python 3.11 and 3.13+ where audioop is removed).
Used to bridge Telnyx Media Streams (8 kHz mu-law base64) <-> Pipecat / Gemini Live PCM.
"""

import array
import base64
import struct

MULAW_BIAS = 0x84
MULAW_CLIP = 32635

# Precomputed 256-entry decoding table: mu-law byte -> signed 16-bit PCM sample
_MULAW_TO_LINEAR = [0] * 256
for _i in range(256):
    _u = (~_i) & 0xFF
    _sign = _u & 0x80
    _exp = (_u >> 4) & 0x07
    _mant = _u & 0x0F
    _sample = (((_mant << 3) + MULAW_BIAS) << _exp) - MULAW_BIAS
    _MULAW_TO_LINEAR[_i] = -_sample if _sign else _sample


def linear_sample_to_mulaw_byte(pcm: int) -> int:
    """Encodes a single signed 16-bit PCM sample into a G.711 mu-law byte."""
    sample = max(-32768, min(32767, int(pcm)))
    sign = 0x80 if sample < 0 else 0
    if sample < 0:
        sample = -sample
    if sample > MULAW_CLIP:
        sample = MULAW_CLIP
    sample += MULAW_BIAS

    exponent = 7
    mask = 0x4000
    while (sample & mask) == 0 and exponent > 0:
        exponent -= 1
        mask >>= 1
    mantissa = (sample >> (exponent + 3)) & 0x0F
    return (~(sign | (exponent << 4) | mantissa)) & 0xFF


def mulaw8k_to_pcm16k(mulaw_bytes: bytes) -> bytes:
    """Decodes 8 kHz G.711 mu-law bytes and linearly upsamples 2x to 16 kHz s16le PCM bytes."""
    n = len(mulaw_bytes)
    if n == 0:
        return b""

    decoded = [_MULAW_TO_LINEAR[b] for b in mulaw_bytes]
    out = array.array("h")
    out_append = out.append
    for i in range(n):
        s0 = decoded[i]
        s1 = decoded[i + 1] if i + 1 < n else s0
        out_append(s0)
        out_append(int(round((s0 + s1) * 0.5)))
    return out.tobytes()


def pcm_to_mulaw8k(pcm_bytes: bytes, sample_rate: int = 24000) -> bytes:
    """
    Downsamples signed 16-bit LE PCM bytes to 8 kHz using box-filter averaging
    and encodes as ITU-T G.711 mu-law bytes for Telnyx outbound streaming.
    Supports 24000 Hz (3:1), 16000 Hz (2:1), and 8000 Hz (1:1).
    """
    even_len = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if even_len <= 0:
        return b""

    total_samples = even_len // 2
    samples = struct.unpack(f"<{total_samples}h", pcm_bytes[:even_len])

    ratio = 1
    if sample_rate >= 24000:
        ratio = 3
    elif sample_rate >= 16000:
        ratio = 2

    out_count = total_samples // ratio
    if out_count <= 0:
        return b""

    out = bytearray(out_count)
    for j in range(out_count):
        base = j * ratio
        if ratio == 1:
            avg = samples[base]
        elif ratio == 2:
            avg = (samples[base] + samples[base + 1]) // 2
        else:
            avg = (samples[base] + samples[base + 1] + samples[base + 2]) // 3
        out[j] = linear_sample_to_mulaw_byte(avg)
    return bytes(out)


def mulaw8k_b64_to_pcm16k(mulaw_b64: str) -> bytes:
    raw = base64.b64decode(mulaw_b64.strip())
    return mulaw8k_to_pcm16k(raw)


def pcm_to_mulaw8k_b64(pcm_bytes: bytes, sample_rate: int = 24000) -> str:
    encoded = pcm_to_mulaw8k(pcm_bytes, sample_rate=sample_rate)
    return base64.b64encode(encoded).decode("ascii")
