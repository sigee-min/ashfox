import { recipeSeed } from './validate';
import { isSoundDecimal, roundedScalar, type SoundScalar } from './scalar';
import { type SoundParser, readNumberAndUnit } from './sourceBlock';
import { convertUnitValue, isParamRef, type ParamValue, type UnitDim } from './soundUnits';

export type SoundParameter =
  { readonly value: string | boolean } | { readonly decimal: string; readonly unit?: string };
const readParamValue = (cursor: SoundParser): SoundParameter => {
  if (cursor.current.kind === 'string') return { value: cursor.read('string').value };
  if (cursor.current.kind === 'identifier') {
    const w = cursor.name();
    return { value: w === 'true' ? true : w === 'false' ? false : w };
  }
  const { num, unit } = readNumberAndUnit(cursor);
  return Object.freeze({ decimal: num, ...(unit ? { unit } : {}) });
};

export const parseParamBlock = (
  cursor: SoundParser,
  declarations?: Record<string, SoundParameter>,
): Record<string, SoundParameter> => {
  cursor.take('{');
  const out: Record<string, SoundParameter> = declarations ?? Object.create(null);
  cursor.statements(() => {
    const key = cursor.field();
    if (Object.hasOwn(out, key)) cursor.fail(`duplicate param ${key}`, undefined, { actual: key });
    cursor.take('=');
    out[key] = readParamValue(cursor);
    cursor.take(';');
    if (declarations) cursor.params.add(key);
  });
  cursor.take('}');
  return out;
};

// Imports share unchanged bindings, while each override owns a distinct decimal.
const conversions = new WeakMap<SoundParameter, Map<UnitDim, SoundScalar>>();

const resolveRef = (
  val: ParamValue,
  params: Readonly<Record<string, SoundParameter>>,
  fail: (msg: string) => never,
) => {
  const e = params[val.$param];
  if (!e) return fail(`unknown param "${val.$param}"`);
  if (!('decimal' in e)) return e.value;
  const byDimension = conversions.get(e) ?? new Map<UnitDim, SoundScalar>();
  const cached = byDimension.get(val.$dim);
  if (cached !== undefined) return cached;
  const result = convertUnitValue(e.decimal, e.unit, val.$dim, fail);
  if (isSoundDecimal(result)) {
    Object.freeze(result.expression);
    Object.freeze(result);
  }
  byDimension.set(val.$dim, result);
  conversions.set(e, byDimension);
  return result;
};

const mapBranch = (val: object, visit: (item: unknown) => unknown): object => {
  let result: object = val;
  for (const [key, item] of Object.entries(val)) {
    const value = visit(item);
    if (value === item) continue;
    if (result === val) result = Array.isArray(val) ? val.slice() : { ...val };
    Reflect.set(result, key, value);
  }
  return result;
};

// A repeated sequence shares its steps. Visit each branch once per binding or
// worker conversion and copy only the ancestors of changed leaves.
const transformSound = (root: unknown, leaf: (value: SoundScalar | ParamValue) => unknown) => {
  const seen = new Map<object, object>();
  const visit = (val: unknown): unknown => {
    if (!val || typeof val !== 'object') return val;
    if (isSoundDecimal(val) || isParamRef(val)) return leaf(val);
    const cached = seen.get(val);
    if (cached) return cached;
    const result = mapBranch(val, visit);
    seen.set(val, result);
    return result;
  };
  return visit(root);
};

export const resolveParamValue = (
  val: unknown,
  params: Readonly<Record<string, SoundParameter>>,
  fail: (msg: string) => never,
) => transformSound(val, (item) => (isParamRef(item) ? resolveRef(item, params, fail) : item));

/** Default loop crossfade: 5% of the resolved loop length, clamped to 2-80 ms. */
const withLoopCrossfade = (playback: unknown): unknown => {
  const p = playback as Record<string, unknown> | null;
  if (p?.kind !== 'loop' || p.crossfade !== undefined) return playback;
  const start = roundedScalar(p.start),
    end = roundedScalar(p.end);
  if (typeof start !== 'number' || typeof end !== 'number') return playback;
  return { ...p, crossfade: Math.min(0.08, Math.max(0.002, (end - start) * 0.05)) };
};

export const applySoundDefaults = (
  body: Record<string, unknown>,
  params: Readonly<Record<string, SoundParameter>>,
  fail: (msg: string) => never,
  seedOverride?: number,
) => {
  const r = { ...(resolveParamValue(body, params, fail) as Record<string, unknown>) };
  r.sample_rate ??= 48000;
  r.channels ??= 2;
  r.playback ??= { kind: 'oneshot' };
  r.playback = withLoopCrossfade(r.playback);
  if (seedOverride !== undefined) {
    recipeSeed(r.seed);
    r.seed = seedOverride;
  }
  const seed = roundedScalar(r.seed);
  if (r.variants === undefined && typeof seed === 'number') {
    const s = seed >>> 0;
    r.variants = [
      { id: 'base', seed: s },
      { id: 'alternate', seed: (s ^ 0x9e3779b9) >>> 0 || 1 },
    ];
  }
  return {
    raw: r,
    forWorker() {
      return transformSound(r, (item) => (isSoundDecimal(item) ? item.rounded : item)) as Record<
        string,
        unknown
      >;
    },
  };
};
