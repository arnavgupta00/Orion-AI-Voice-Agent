/**
 * Cheap linear-interpolation resamplers for PCM int16 audio.
 *
 *   - downmix48kStereoTo16kMono : SFU → Deepgram STT
 *   - upmix24kMonoTo48kStereo   : Deepgram TTS → SFU ingest adapter
 *
 * Linear interpolation is good enough for voice (anti-aliasing artifacts
 * are inaudible on speech). Production-grade resamplers would use a
 * windowed-sinc filter, but at Worker CPU budgets linear is the right call.
 */

const I16_MAX = 32767;
const I16_MIN = -32768;

function clampI16(v: number): number {
  return v < I16_MIN ? I16_MIN : v > I16_MAX ? I16_MAX : v | 0;
}

/** 48 kHz interleaved stereo Int16 → 16 kHz mono Int16. */
export function downmix48kStereoTo16kMono(input: Int16Array): Int16Array {
  // Average L+R, then take every 3rd sample (48k / 16k = 3).
  const monoLen = input.length >> 1; // pairs
  const outLen = Math.floor(monoLen / 3);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = i * 3 * 2;
    const l = input[src] ?? 0;
    const r = input[src + 1] ?? 0;
    out[i] = clampI16((l + r) >> 1);
  }
  return out;
}

/** 24 kHz mono Int16 → 48 kHz interleaved stereo Int16. */
export function upmix24kMonoTo48kStereo(input: Int16Array): Int16Array {
  // 24k → 48k = 2x upsample. Linear interpolate between adjacent samples,
  // duplicate to L/R for stereo.
  const out = new Int16Array(input.length * 2 * 2);
  for (let i = 0; i < input.length; i++) {
    const a = input[i] ?? 0;
    const b = input[i + 1] ?? a;
    const mid = clampI16((a + b) >> 1);
    const j = i * 4;
    out[j] = a;     // L sample n
    out[j + 1] = a; // R sample n
    out[j + 2] = mid;
    out[j + 3] = mid;
  }
  return out;
}

/** Convert a Uint8Array (little-endian Int16 PCM) view to Int16Array. */
export function u8ToI16LE(buf: Uint8Array): Int16Array {
  // Avoid alignment issues by copying.
  const out = new Int16Array(buf.length >> 1);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

export function i16ToU8LE(input: Int16Array): Uint8Array {
  const out = new Uint8Array(input.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < input.length; i++) view.setInt16(i * 2, input[i]!, true);
  return out;
}
