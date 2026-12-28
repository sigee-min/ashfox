import { applyEasing, clamp01 } from '@ashfox/internal-contracts';
import { mixOklabHex } from '../textures/oklch';
import type {
  CompiledVfxElement,
  VfxElementSpec,
  VfxLifeStop,
  VfxPalette,
  VfxPaletteRole,
} from './contract';

/** Evaluate a piecewise scalar life curve over normalized age t in [0, 1]. */
export const evalScalarLifeCurve = (stops: readonly VfxLifeStop<number>[], t: number): number => {
  if (stops.length === 0) return 1;
  if (stops.length === 1) return stops[0]!.value;
  const u = t < 0 ? 0 : t > 1 ? 1 : t;
  if (u <= stops[0]!.t) return stops[0]!.value;
  for (let i = 0; i < stops.length - 1; i += 1) {
    const a = stops[i]!;
    const b = stops[i + 1]!;
    if (u <= b.t) {
      const span = Math.max(1e-6, b.t - a.t);
      const frac = applyEasing((u - a.t) / span, b.easing ?? a.easing, 'power');
      return a.value + (b.value - a.value) * frac;
    }
  }
  return stops[stops.length - 1]!.value;
};

/** Max scale error of LINEAR glTF playback against the eased evaluator. */
const SCALE_TRACK_TOLERANCE = 0.004;
const SCALE_TRACK_MAX_DEPTH = 7;

/**
 * Split [u0, u1] until LINEAR playback between the ends stays within
 * tolerance of `evalScalarLifeCurve` at the interior probes, so the exported
 * track follows the same evaluator the preview uses.
 */
const pushEasedSegment = (
  stops: readonly VfxLifeStop<number>[],
  u0: number,
  u1: number,
  depth: number,
  push: (u: number, value: number) => void,
): void => {
  const v0 = evalScalarLifeCurve(stops, u0);
  const v1 = evalScalarLifeCurve(stops, u1);
  const fits = [0.25, 0.5, 0.75].every((f) => {
    const u = u0 + (u1 - u0) * f;
    return Math.abs(evalScalarLifeCurve(stops, u) - (v0 + (v1 - v0) * f)) <= SCALE_TRACK_TOLERANCE;
  });
  if (fits || depth >= SCALE_TRACK_MAX_DEPTH) return;
  const mid = (u0 + u1) * 0.5;
  pushEasedSegment(stops, u0, mid, depth + 1, push);
  push(mid, evalScalarLifeCurve(stops, mid));
  pushEasedSegment(stops, mid, u1, depth + 1, push);
};

export function emissionStops({
  emissive = 1,
  emissiveOverLife = [{ t: 0, value: 1 }],
}: Pick<VfxElementSpec, 'emissive' | 'emissiveOverLife'>) {
  if (
    !Number.isFinite(emissive) ||
    !Number.isFinite(Math.fround(emissive)) ||
    emissive < 0 ||
    !Array.isArray(emissiveOverLife) ||
    !emissiveOverLife.length
  )
    throw new RangeError('Expected finite nonnegative emissive gain and nonempty curve.');
  let last = -1;
  return emissiveOverLife.map((stop: VfxLifeStop<number>) => {
    const { t, value } = stop;
    if (!(
      Number.isFinite(t) &&
      t >= 0 &&
      t <= 1 &&
      Math.fround(t) > last &&
      value >= 0 &&
      Number.isFinite(value) &&
      Number.isFinite(Math.fround(value * emissive))
    ))
      throw new RangeError(
        'Expected ordered emissive_over_life stops in [0,1] with finite nonnegative gain.',
      );
    last = Math.fround(t);
    return { ...stop, value: value * emissive };
  });
}

export const scaleStopsToTrack = (
  el: CompiledVfxElement,
  duration: number,
): { readonly times: number[]; readonly values: number[] } => {
  const stops = el.scaleCurve;
  const times: number[] = [];
  const values: number[] = [];
  const span = Math.max(0.01, el.endTime - el.startTime);
  if (el.startTime > 0.001) {
    times.push(0, Math.max(0, el.startTime - 0.001));
    values.push(0, 0, 0, 0, 0, 0);
  }
  const push = (u: number, value: number): void => {
    const t = Number((el.startTime + u * span).toFixed(4));
    if (times.length > 0 && t <= times[times.length - 1]!) return;
    times.push(t);
    const s = Math.max(0.0001, value);
    values.push(s, s, s);
  };
  if (stops.length === 0) {
    // The evaluator's empty-curve value, held over the element window.
    push(0, evalScalarLifeCurve(stops, 0));
    push(1, evalScalarLifeCurve(stops, 1));
  }
  stops.forEach((stop, i) => {
    const prev = stops[i - 1];
    const easing = prev ? (stop.easing ?? prev.easing) : undefined;
    if (prev && easing && easing !== 'linear') {
      pushEasedSegment(stops, prev.t, stop.t, 0, push);
    }
    push(stop.t, stop.value);
  });
  if (el.endTime < duration - 0.001) {
    times.push(Number((el.endTime + 0.001).toFixed(4)), duration);
    values.push(0, 0, 0, 0, 0, 0);
  }
  return { times, values };
};

/**
 * The one colour-over-life sampling every VFX target ships: two OKLab-blended stops per role.
 * Targets that interpolate linearly between keys (Bedrock tinting, baked GLB colours) receive
 * identical pre-sampled stops.
 */
export const paletteRampStops = (
  palette: VfxPalette,
  roles: readonly VfxPaletteRole[],
): readonly { readonly t: number; readonly hex: string }[] => {
  const count = Math.max(2, roles.length * 2);
  const out: { readonly t: number; readonly hex: string }[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = i / (count - 1);
    let hex: string;
    if (roles.length === 0) hex = palette.core;
    else if (roles.length === 1) hex = palette[roles[0]!];
    else {
      const u = clamp01(t) * (roles.length - 1);
      const idx = Math.min(roles.length - 2, Math.floor(u));
      hex = mixOklabHex(palette[roles[idx]!], palette[roles[idx + 1]!], u - idx);
    }
    out.push(Object.freeze({ t, hex }));
  }
  return Object.freeze(out);
};
