import { measureLufs } from './loudness';
import { masterVariants } from './master';
import { fail } from './validate';
import { encodeWav, quantizePcm16 } from './wav';

const HEADER_BYTES = 44;

/**
 * Downmix a canonical PCM16 stereo WAV to mono for positional playback.
 * The `(L + R) / sqrt(2)` mix is leveled through the shared loudness authority
 * back to the stereo source's own BS.1770 loudness, under a true-peak limiter
 * whose ceiling is the source's sample peak, so the delivered mono file keeps
 * the master's loudness contract and never exceeds its ceiling. A result more
 * than the mastering tolerance off fails instead of shipping quieter. Loudness
 * is measured after PCM16 quantization, including cancellation to silence.
 * Mono input is returned unchanged.
 */
export const downmixWavToMono = (wav: Uint8Array): Uint8Array => {
  if (wav.length < HEADER_BYTES) fail('wav', 'expected a PCM16 WAV');
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const channels = view.getUint16(22, true);
  if (channels === 1) return wav;
  if (channels !== 2 || view.getUint16(34, true) !== 16)
    fail('wav', 'expected a mono or stereo PCM16 WAV');
  const rate = view.getUint32(24, true);
  const frames = Math.floor((wav.length - HEADER_BYTES) / 4);
  const stereo = new Float64Array(frames * 2);
  const mono = new Float64Array(frames);
  let peak = 0;
  for (let i = 0; i < frames; i += 1) {
    const l = view.getInt16(HEADER_BYTES + i * 4, true) / 32767;
    const r = view.getInt16(HEADER_BYTES + i * 4 + 2, true) / 32767;
    stereo[i * 2] = l;
    stereo[i * 2 + 1] = r;
    peak = Math.max(peak, Math.abs(l), Math.abs(r));
    mono[i] = (l + r) * Math.SQRT1_2;
  }
  if (peak === 0) return encodeWav(mono, rate, 1);
  const targetLufs = measureLufs(stereo, 2, rate);
  // Below the loudness gate the source still sets the limiter ceiling.
  const policy = {
    gainDb: 0,
    peakDb: 20 * Math.log10(Math.min(1, peak)),
    ...(Number.isFinite(targetLufs) ? { targetLufs } : {}),
    limit: true,
  };
  const [pcm] = masterVariants([{ work: mono, padded: null }], policy, 1, rate, {
    scope: 'downmix',
    finalize: quantizePcm16,
  });
  return encodeWav(pcm!, rate, 1);
};
