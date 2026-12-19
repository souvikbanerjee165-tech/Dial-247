/**
 * Pure TypeScript ITU-T G.711 mu-law (PCMU, 8 kHz) <-> Linear PCM (16 kHz / 24 kHz) codec
 * for zero-dependency bidirectional Telnyx Media Stream <-> Gemini Live Native Audio bridging.
 */

const MULAW_TO_LINEAR = new Int16Array(256);

for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  MULAW_TO_LINEAR[i] = sign !== 0 ? -sample : sample;
}

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

export function linearSampleToMulawByte(pcm: number): number {
  let sample = Math.max(-32768, Math.min(32767, pcm | 0));
  const sign = sample < 0 ? 0x80 : 0;
  if (sample < 0) sample = -sample;
  if (sample > MULAW_CLIP) sample = MULAW_CLIP;
  sample += MULAW_BIAS;

  let exponent = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; exponent--, mask >>= 1) {}
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/**
 * Decodes Telnyx 8 kHz mu-law (PCMU) base64 frames and linearly upsamples 2x
 * to 16 kHz signed 16-bit little-endian PCM base64 for Gemini Live input.
 */
export function mulaw8kBase64ToPcm16kBase64(mulawB64: string): string {
  const ulawBuf = Buffer.from(mulawB64, 'base64');
  if (ulawBuf.length === 0) return '';

  const outBuf = Buffer.allocUnsafe(ulawBuf.length * 4);
  for (let i = 0; i < ulawBuf.length; i++) {
    const s0 = MULAW_TO_LINEAR[ulawBuf[i]];
    const s1 = i + 1 < ulawBuf.length ? MULAW_TO_LINEAR[ulawBuf[i + 1]] : s0;
    const mid = Math.round((s0 + s1) * 0.5);
    outBuf.writeInt16LE(s0, i * 4);
    outBuf.writeInt16LE(mid, i * 4 + 2);
  }
  return outBuf.toString('base64');
}

/**
 * Box-filter downsamples Gemini Live 24 kHz signed 16-bit LE PCM base64 (3:1 -> 8 kHz)
 * and encodes as ITU-T G.711 mu-law (PCMU) base64 for Telnyx outbound RTP playback.
 */
export function pcm24kBase64ToMulaw8kBase64(pcm24kB64: string): string {
  const pcmBuf = Buffer.from(pcm24kB64, 'base64');
  const evenLen = pcmBuf.length - (pcmBuf.length % 2);
  const totalSamples = evenLen / 2;
  const outSamples = Math.floor(totalSamples / 3);
  if (outSamples <= 0) return '';

  const outBuf = Buffer.allocUnsafe(outSamples);
  for (let j = 0; j < outSamples; j++) {
    const byteOffset = j * 6;
    const avg = Math.round(
      (pcmBuf.readInt16LE(byteOffset) +
        pcmBuf.readInt16LE(byteOffset + 2) +
        pcmBuf.readInt16LE(byteOffset + 4)) /
        3
    );
    outBuf[j] = linearSampleToMulawByte(avg);
  }
  return outBuf.toString('base64');
}
