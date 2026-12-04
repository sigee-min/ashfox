// Loop tuning for the waveguide models: the delay line length is the target period minus the
// phase delay that the in-loop filters add at the fundamental, so every model plays its `pitch`.

/** Phase (radians) of a first-order section (b0 + b1 z^-1) / (1 + a1 z^-1) at `w` rad/sample. */
const firstOrderPhase = (b0: number, b1: number, a1: number, w: number): number => {
  const c = Math.cos(w);
  const s = Math.sin(w);
  return Math.atan2(-b1 * s, b0 + b1 * c) - Math.atan2(-a1 * s, 1 + a1 * c);
};

/** Pole of the in-loop DC blocker shared by every waveguide model. */
export const DC_BLOCK_POLE = 0.996;

export interface LoopFilters {
  /** First-order allpass dispersion coefficient; omitted when the loop has no allpass stage. */
  readonly allpass?: number;
  /** One-pole lowpass smoothing factor `lp += alpha * (x - lp)`. */
  readonly lowpass: number;
}

/** Phase delay in samples that the allpass, lowpass and DC blocker add at `w` rad/sample. */
export const loopFilterDelay = (filters: LoopFilters, w: number): number => {
  const c = filters.allpass;
  const ap = c === undefined ? 0 : firstOrderPhase(c, 1, c, w);
  const lp = firstOrderPhase(filters.lowpass, 0, filters.lowpass - 1, w);
  const dc = firstOrderPhase(1, -1, -DC_BLOCK_POLE, w);
  return -(ap + lp + dc) / w;
};

/**
 * Delay-line read length that closes a loop of `period` samples (`inverted` loops close over
 * half a period) once `extraPhase` radians of in-loop phase are added at the fundamental.
 */
export const tunedLoopDelay = (
  filters: LoopFilters,
  rate: number,
  hz: number,
  inverted = false,
  extraPhase = 0,
): number => {
  const w = (2 * Math.PI * hz) / rate;
  const target = inverted ? rate / (2 * hz) : rate / hz;
  return target - loopFilterDelay(filters, w) + extraPhase / w;
};
