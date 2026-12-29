/** Identifiers belong to the selected look, in declaration order. */
export type WorldTimeStage = string;
export const MAX_TIME_KEYS = 256;
export const isWorldTimeStage = (value: unknown): value is WorldTimeStage =>
  typeof value === 'string' && /^[a-zA-Z_][a-zA-Z_0-9]*$/u.test(value) && value !== 'final';

export interface TimeKey {
  readonly stage: string;
  readonly durationS: number;
  readonly interpolation: 'linear' | 'hold';
  readonly emission: number;
  readonly daylight: boolean;
  readonly weatherTint: readonly [number, number, number];
  readonly particleTint: readonly [number, number, number];
  readonly sunKeyRgb: readonly [number, number, number];
  readonly skyBounceRgb: readonly [number, number, number];
  readonly groundBounceRgb: readonly [number, number, number];
}

/** Larger gaps than one mixer probe cancel any pending and playing sounds. */
export const worldTimeJump = (prior: number, seconds: number) =>
  seconds < prior || seconds - prior > 0.25;

function timeKeyIndex(starts: readonly number[], seconds: number) {
  let lo = 0,
    hi = starts.length;
  while (hi > lo + 1) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid]! > seconds) hi = mid;
    else lo = mid;
  }
  return lo;
}

/** A seek samples only its destination. The closing edge belongs to the next key. */
export function worldClock<T extends Pick<TimeKey, 'stage' | 'durationS'>>(keys: readonly T[]) {
  const starts: number[] = [];
  const ids = new Map<string, number>();
  let period = 0;
  if (!keys.length || keys.length > MAX_TIME_KEYS) throw new RangeError('Invalid timeline length');
  for (const { stage, durationS } of keys) {
    if (
      !isWorldTimeStage(stage) ||
      ids.has(stage) ||
      typeof durationS !== 'number' ||
      !(durationS >= 0.001 && durationS <= 86400000)
    )
      throw new RangeError('Invalid time key ' + stage);
    ids.set(stage, starts.length);
    starts.push(period);
    period += durationS;
  }
  function at(elapsed: number, origin?: string) {
    const index = origin === undefined ? 0 : ids.get(origin);
    if (index === undefined) throw new RangeError('Unknown time key ' + origin);
    const seconds = starts[index]! + elapsed;
    if (!Number.isFinite(seconds)) throw new RangeError('Expected finite world seconds');
    const remainder = (starts[index]! + (elapsed % period)) % period;
    const t = remainder < 0 ? remainder + period : remainder;
    const lo = timeKeyIndex(starts, t);
    const key = keys[lo]!;
    return {
      key,
      next: keys[(lo + 1) % keys.length]!,
      fraction: (t - starts[lo]!) / key.durationS,
      seconds,
    };
  }
  function seek(stage: string, fraction = 0) {
    const index = ids.get(stage);
    if (index === undefined) return;
    if (!(fraction >= 0 && fraction <= 1))
      throw new RangeError('Expected a stage fraction in [0, 1]');
    return at(starts[index]! + keys[index]!.durationS * fraction);
  }
  return { keys, at, seek, period };
}
