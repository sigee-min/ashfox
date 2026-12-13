import { isSoundDecimal, roundedScalar } from './scalar';
import type { SoundCursor } from './sourceBlock';
import { convertUnitValue, isParamRef, type ParamValue, readNumberAndUnit } from './soundUnits';

export type SoundParameter =
  { readonly value: string | boolean } | { readonly decimal: string; readonly unit?: string };
const readParamValue = (cursor: SoundCursor): SoundParameter => {
  const next = cursor.peek();
  if (next === '"') return { value: cursor.stringLiteral() };
  if (/^[a-zA-Z_]/.test(next)) {
    const w = cursor.name();
    return { value: w === 'true' ? true : w === 'false' ? false : w };
  }
  const { num, unit } = readNumberAndUnit(cursor);
  return { decimal: num, ...(unit ? { unit } : {}) };
};

export const parseParamBlock = (
  cursor: SoundCursor,
  register = true,
): Record<string, SoundParameter> => {
  cursor.take('{');
  const out: Record<string, SoundParameter> = Object.create(null);
  cursor.statements(() => {
    const key = cursor.name();
    if (/[A-Z]/.test(key))
      cursor.fail(`camelCase param "${key}" removed`, undefined, undefined, 'sound.legacy-syntax');
    if (Object.hasOwn(out, key)) cursor.fail(`duplicate param ${key}`);
    cursor.take('=');
    out[key] = readParamValue(cursor);
    cursor.take(';');
    if (register) cursor.params.add(key);
  });
  cursor.take('}');
  return out;
};

const resolveRef = (
  val: ParamValue,
  params: Readonly<Record<string, SoundParameter>>,
  fail: (msg: string) => never,
) => {
  const e = params[val.$param];
  if (!e) return fail(`unknown param "${val.$param}"`);
  return 'decimal' in e ? convertUnitValue(e.decimal, e.unit, val.$dim, fail) : e.value;
};

const resolveValue = (
  val: unknown,
  params: Readonly<Record<string, SoundParameter>>,
  fail: (msg: string) => never,
  narrow: (() => void)[],
): unknown => {
  if (!val || typeof val !== 'object' || isSoundDecimal(val)) return val;
  if (isParamRef(val)) return resolveRef(val, params, fail);
  if (Array.isArray(val)) {
    const out: unknown[] = [];
    for (const item of val) {
      const value = resolveValue(item, params, fail, narrow);
      const index = out.push(value) - 1;
      if (isSoundDecimal(value))
        narrow.push(() => {
          out[index] = value.rounded;
        });
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(val)) {
    const value = resolveValue(item, params, fail, narrow);
    out[key] = value;
    if (isSoundDecimal(value))
      narrow.push(() => {
        out[key] = value.rounded;
      });
  }
  return out;
};

export const resolveParamValue = (
  val: unknown,
  params: Readonly<Record<string, SoundParameter>>,
  fail: (msg: string) => never,
) => resolveValue(val, params, fail, []);

/** Default loop crossfade: 5% of the resolved loop length, clamped to 2-80 ms. */
const withLoopCrossfade = (playback: unknown): unknown => {
  const p = playback as Record<string, unknown> | null;
  if (p?.kind !== 'loop' || p.crossfade !== undefined) return playback;
  const start = roundedScalar(p.start),
    end = roundedScalar(p.end);
  if (typeof start !== 'number' || typeof end !== 'number') return playback;
  p.crossfade = Math.min(0.08, Math.max(0.002, (end - start) * 0.05));
  return p;
};

export const applySoundDefaults = (
  body: Record<string, unknown>,
  params: Readonly<Record<string, SoundParameter>>,
  fail: (msg: string) => never,
) => {
  const narrow: (() => void)[] = [];
  const r = resolveValue(body, params, fail, narrow) as Record<string, unknown>;
  r.sample_rate ??= 48000;
  r.channels ??= 2;
  r.playback ??= { kind: 'oneshot' };
  r.playback = withLoopCrossfade(r.playback);
  const seed = roundedScalar(r.seed);
  if (r.variants === undefined && typeof seed === 'number') {
    const s = seed >>> 0;
    r.variants = [
      { id: 'base', seed: s },
      { id: 'alternate', seed: (s ^ 0x9e3779b9) >>> 0 || 1 },
    ];
  }
  // Only the fresh draft owns these slots. Preserve source order for worker serialization.
  return {
    raw: r,
    forWorker() {
      for (const commit of narrow) commit();
      return r;
    },
  };
};
