/** A source track's key times projected into the clip's current playback segment. */
interface ClockSegment {
  readonly start: number;
  readonly end: number;
  readonly offset: number;
}

/** An authored boundary that cannot be represented even at canonical binary64 precision. */
export class MotionTimingError extends Error {}

export interface TrackSample {
  readonly time: number;
  readonly offset: number;
}

export interface TrackClock {
  readonly seam: number | null;
  readonly sample: (time: number) => TrackSample;
  readonly keyTimes: (sourceTime: number) => readonly number[];
}

const projectedKeyTime = (sourceTime: number, offset: number): number => sourceTime + offset;

/** Locate the outgoing segment of the last key at/before the sample, holding both ends. */
export const keySample = (
  keys: readonly { readonly time: number }[],
  sample: TrackSample,
): { readonly index: number; readonly progress: number } => {
  const { time, offset } = sample;
  let lo = 0;
  let hi = keys.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (projectedKeyTime(keys[mid]!.time, offset) <= time) lo = mid;
    else hi = mid - 1;
  }
  if (lo === keys.length - 1) return { index: lo, progress: 0 };
  const start = projectedKeyTime(keys[lo]!.time, offset);
  const span = projectedKeyTime(keys[lo + 1]!.time, offset) - start;
  return { index: lo, progress: span > 0 ? Math.max(0, (time - start) / span) : 0 };
};

const wrappedClipTime = (time: number, duration: number, wraps: boolean): number => {
  if (!wraps || (time >= 0 && time <= duration)) return time;
  const t = time % duration;
  return t < 0 ? t + duration : t;
};

const keyInSegment = (
  sourceTime: number,
  segment: ClockSegment,
  ownsEnd: boolean,
): readonly number[] => {
  const sourceStart = segment.start - segment.offset;
  const sourceEnd = segment.end - segment.offset;
  if (sourceTime < sourceStart || sourceTime > sourceEnd || (!ownsEnd && sourceTime === sourceEnd))
    return [];
  const t = projectedKeyTime(sourceTime, segment.offset);
  if (
    (sourceTime > sourceStart && t <= segment.start) ||
    (sourceTime < sourceEnd && t >= segment.end)
  ) {
    throw new MotionTimingError(
      `Authored key at ${sourceTime}s collapses at the clip segment boundary ${t}s.`,
    );
  }
  return [t];
};

/**
 * Both sampling and transition enumeration compare times in clip space, not by
 * subtracting the phase from a clip time. Inverting that addition can lose the
 * exact boundary to binary64 rounding. Each wrapped segment owns its own keys;
 * the first segment excludes the seam and the last includes the clip endpoint.
 */
export const trackClock = (duration: number, loop: boolean, antiphase = false): TrackClock => {
  const half = antiphase ? duration / 2 : 0;
  const wraps = loop && duration > 0;
  const seam = wraps && antiphase ? half : null;
  const segments: readonly ClockSegment[] =
    seam === null
      ? [{ start: 0, end: duration, offset: -half }]
      : [
          { start: 0, end: seam, offset: -half },
          { start: seam, end: duration, offset: half },
        ];
  return {
    seam,
    sample: (time) => {
      const t = wrappedClipTime(time, duration, wraps);
      const segment = seam !== null && t >= seam ? segments[1]! : segments[0]!;
      return { time: t, offset: segment.offset };
    },
    keyTimes: (sourceTime) =>
      segments.flatMap((segment, index) =>
        keyInSegment(sourceTime, segment, index === segments.length - 1),
      ),
  };
};

const adjacentTime = (time: number, direction: 1 | -1): number => {
  if (time === 0) return direction * Number.MIN_VALUE;
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, time);
  bits.setBigUint64(0, bits.getBigUint64(0) + BigInt(time > 0 ? direction : -direction));
  return bits.getFloat64(0);
};

/** The immediately preceding binary64 sample, for inspecting the left side of a jump. */
export const previousTime = (time: number): number => adjacentTime(time, -1);

/** The first binary64 sample after an inclusive timing boundary. */
export const nextTime = (time: number): number => adjacentTime(time, 1);
