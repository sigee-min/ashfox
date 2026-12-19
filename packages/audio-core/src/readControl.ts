import { exceeds, roundedScalar, isSoundDecimal } from './scalar';
import { soundSchemas } from './schema';
import type { Control, CurveEasing, CurvePoint, FilterSpec, GainControl } from './contract';
import { scalar, MAX_CONTROL_POINTS, choice, soundBlock, fail, list, number } from './validate';

const CURVE_EASINGS: readonly CurveEasing[] = [
  'linear',
  'smooth',
  'ease_in',
  'ease_out',
  'ease_in_out',
  'snap',
];

const validateControlPoint = (
  raw: unknown,
  i: number,
  count: number,
  previous: number,
  min: number,
  max: number,
  isLog: boolean,
  path: string,
): CurvePoint => {
  const p = `${path}.points[${i}]`;
  const point = soundBlock(raw, soundSchemas.point, p);
  const position = scalar(point.at, 0, 1, p + '.at');
  if ((i === 0 && exceeds(position, 0)) || (i === count - 1 && exceeds(1, position))) {
    fail(p + '.at', 'knots must strictly increase from 0 to 1');
  }
  const at = roundedScalar(position);
  if (at <= previous) {
    fail(p + '.at', 'knots must strictly increase from 0 to 1');
  }
  const v = number(point.value, min, max, p + '.value');
  if (isLog && v === 0) fail(p + '.value', 'log values must be positive');
  const easing =
    point.easing !== undefined ? choice(point.easing, CURVE_EASINGS, p + '.easing') : undefined;
  return easing !== undefined ? { at, value: v, easing } : { at, value: v };
};

/** Parse a scalar constant or piecewise curve control value. */
export const readControl = (
  value: unknown,
  min: number,
  max: number,
  path: string,
  linear = false,
): Control => {
  if (isSoundDecimal(value) || typeof value === 'number') return number(value, min, max, path);
  const c = soundBlock(value, soundSchemas.control, path);
  const domain = choice(c.domain, linear ? ['linear'] : ['linear', 'log'], path + '.domain');
  const interpolation = choice(c.interpolation, ['linear', 'smooth'], path + '.interpolation');
  let previous = -1;
  const rawPoints = list(c.points, 2, MAX_CONTROL_POINTS, path + '.points');
  const points = rawPoints.map((raw, i) => {
    const point = validateControlPoint(
      raw,
      i,
      rawPoints.length,
      previous,
      min,
      max,
      domain === 'log',
      path,
    );
    previous = point.at;
    return point;
  });
  return { domain, interpolation, points };
};

/** Parse a voice gain control or AD/ADSR envelope specification. */
export const readGainControl = (value: unknown, path: string): GainControl => {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'env' in value) {
    const r = value as Record<string, unknown>;
    const env = choice(r.env, ['ad', 'adsr'], `${path}.env`);
    soundBlock(r, soundSchemas[env], path);
    const attack = number(r.attack, 0, 10, `${path}.attack`);
    const peak = r.peak !== undefined ? number(r.peak, 0.01, 2, `${path}.peak`) : undefined;
    const curve =
      r.curve !== undefined ? choice(r.curve, ['linear', 'exp'], `${path}.curve`) : undefined;
    const extras = {
      ...(peak !== undefined ? { peak } : {}),
      ...(curve !== undefined ? { curve } : {}),
    };
    if (env === 'ad') return { env: 'ad', attack, ...extras };
    return {
      env: 'adsr',
      attack,
      decay: number(r.decay, 0.002, 10, `${path}.decay`),
      sustain: number(r.sustain, 0, 1, `${path}.sustain`),
      release: number(r.release, 0.002, 10, `${path}.release`),
      ...extras,
    };
  }
  return readControl(value, 0, 2, path, true);
};

/** Parse a per-voice SVF filter block. */
export const readVoiceFilter = (value: unknown, path: string): FilterSpec => {
  const f = soundBlock(value, soundSchemas.filter, path);
  const kind = choice(f.kind, ['lowpass', 'highpass', 'bandpass', 'notch'], `${path}.kind`);
  const cutoff = readControl(f.cutoff, 20, 18000, `${path}.cutoff`);
  return {
    kind,
    cutoff,
    ...(f.q !== undefined ? { q: readControl(f.q, 0.5, 12, `${path}.q`, true) } : {}),
  };
};

/** Parse an optional numeric field within `[min, max]`. */
export const readOptNum = (
  s: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  path: string,
): number | undefined =>
  s[key] !== undefined ? number(s[key], min, max, `${path}.${key}`) : undefined;

/** Parse optional numeric fields within `[min, max]`, preserving spec order. */
export const readOptNums = (
  s: Record<string, unknown>,
  path: string,
  specs: readonly (readonly [key: string, min: number, max: number])[],
): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [key, min, max] of specs) {
    const val = readOptNum(s, key, min, max, path);
    if (val !== undefined) out[key] = val;
  }
  return out;
};
