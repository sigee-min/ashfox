import { slerpQuat } from '../../../../animation/quat';

type Key = readonly number[];
type Quat4 = [number, number, number, number];

/** Value of a sorted track at `t`, interpolated the way the preview evaluator and glTF do. */
const sampleKeysAt = (
  times: readonly number[],
  keys: readonly Key[],
  t: number,
  interpolation: 'LINEAR' | 'STEP',
  rotation: boolean,
): Key => {
  if (t <= times[0]!) return keys[0]!;
  for (let i = 0; i < times.length - 1; i += 1) {
    const t0 = times[i]!;
    const t1 = times[i + 1]!;
    if (t >= t1) continue;
    const a = keys[i]!;
    if (interpolation === 'STEP' || t1 <= t0) return a;
    const u = (t - t0) / (t1 - t0);
    const b = keys[i + 1]!;
    if (rotation) return slerpQuat(a as Quat4, b as Quat4, u);
    return a.map((v, c) => v + (b[c]! - v) * u);
  }
  return keys[keys.length - 1]!;
};

/**
 * Clips a track to the clip's [0, ∞) timeline. A track with keys before t = 0 (a visibility
 * timeline whose first switch is at 0) would otherwise write negative sampler inputs, which
 * glTF forbids; the clipped track keeps the exact pose the evaluator shows at t = 0.
 */
export const clipTrackToClipStart = (
  times: readonly number[],
  values: readonly number[],
  componentCount: 3 | 4,
  interpolation: 'LINEAR' | 'STEP',
  rotation: boolean,
): { readonly times: readonly number[]; readonly values: readonly number[] } => {
  if (times.length === 0 || times[0]! >= 0) return { times, values };
  const keys: Key[] = times.map((_, i) =>
    values.slice(i * componentCount, (i + 1) * componentCount),
  );
  const first = times.findIndex((t) => t > 0);
  const tail = first < 0 ? [] : times.slice(first).map((t, i) => [t, i + first] as const);
  const atZero = sampleKeysAt(times, keys, 0, interpolation, rotation);
  return {
    times: [0, ...tail.map(([t]) => t)],
    values: [...atZero, ...tail.flatMap(([, i]) => keys[i]!)],
  };
};
