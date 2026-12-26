import type { SoundVoice } from './contract';
import { readOptNum } from './readControl';
import { soundSchemas } from './schema';
import { fail, list, number, soundBlock } from './validate';

type Body = NonNullable<SoundVoice['body']>;

export const readBody = (raw: unknown, path: string, channels: 1 | 2): Body => {
  const b = soundBlock(raw, soundSchemas.body, path);
  const rate = number(b.rate, 8000, 48000, path + '.rate', true);
  const wet = number(b.wet, 0, 1, path + '.wet');
  const taps = (values: unknown, key: string) =>
    list(values, 1, 64, path + key).map((v, i) => number(v, -1, 1, path + key + '[' + i + ']'));
  const left = taps(b.left, '.left');
  const right = b.right === undefined ? undefined : taps(b.right, '.right');
  if (right && (channels !== 2 || right.length !== left.length))
    fail(path + '.right', 'expected stereo output and equal channel lengths');
  // Trim only common leading silence so interchannel delay survives conversion.
  const first = left.findIndex((v, i) => v !== 0 || (right?.[i] ?? 0) !== 0);
  if (first < 0) fail(path, 'silent body response');
  const count = 1 + Math.round(((left.length - first - 1) * 48000) / rate);
  if (count > 64) fail(path, 'body response exceeds 64 frames at 48000 Hz');
  const convert = (data: number[]) =>
    Array.from({ length: count }, (_, i) => {
      const pos = Math.min(data.length - 1, first + (i * rate) / 48000);
      const index = Math.floor(pos);
      const a = data[index]!;
      return a + ((data[index + 1] ?? a) - a) * (pos - index);
    });
  return {
    rate: 48000,
    left: wet ? convert(left) : [1],
    ...(right && wet ? { right: convert(right) } : {}),
    wet,
    attack: readOptNum(b, 'attack', -1, 1, path) ?? 0,
    sustain: readOptNum(b, 'sustain', -1, 1, path) ?? 0,
  };
};

// Mirrored history keeps the dot product contiguous even across a ring wrap.
const convolver = (taps: readonly number[], norm: number, wet: number) => {
  const n = taps.length;
  const kernel = Float64Array.from(taps, (v) => (v / norm) * wet);
  const history = new Float64Array(2 * n);
  let cursor = 0;
  return (sample: number) => {
    history[cursor] = history[cursor + n] = sample;
    let sum = 0;
    for (let k = 0; k < n; k++) sum += history[cursor + k]! * kernel[k]!;
    if (--cursor < 0) cursor = n - 1;
    return sum;
  };
};

export const createBody = (body: Body, rate: number) => {
  const { left, right = left, wet, attack = 0, sustain = 0 } = body;
  const norm = Math.hypot(...left, ...right) / Math.SQRT2;
  const l = convolver(left, norm, wet),
    r = convolver(right, norm, wet);
  const fastStep = 1 - Math.exp(-1 / (rate * 0.001)),
    slowStep = 1 - Math.exp(-1 / (rate * 0.025));
  let fast = 0,
    slow = 0;
  return (lr: Float64Array) => {
    const a = lr[0]! * (1 - wet) + l(lr[0]!);
    const b = lr[1]! * (1 - wet) + r(lr[1]!);
    const peak = Math.max(Math.abs(a), Math.abs(b));
    fast += (peak - fast) * fastStep;
    slow += (peak - slow) * slowStep;
    const transient = Math.max(0, fast - slow) / Math.max(fast, 1e-12);
    const gain = 1 + attack * transient + sustain * (1 - transient);
    lr[0] = a * gain;
    lr[1] = b * gain;
  };
};
