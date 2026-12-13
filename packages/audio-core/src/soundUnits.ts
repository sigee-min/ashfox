import { scaleDecimal, type SoundDecimal } from './scalar';
import { readAshfoxUnitSuffix } from '@ashfox/internal-contracts';
import { soundDidYouMean } from './validate';

export type UnitDim = 'sec' | 'ms' | 'hz' | 'db' | 'lufs' | 'cents' | 'st' | 'raw' | 'any';
export interface ParamValue {
  readonly $param: string;
  readonly $dim: UnitDim;
}
export interface ParamEntry {
  readonly value: number | string | boolean;
  readonly unit?: string;
}
export const isParamRef = (v: unknown): v is ParamValue =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v) && '$param' in v);

interface UnitCursor {
  offset: number;
  readonly source: string;
  readonly params: Set<string>;
  fail(message: string): never;
  peek(): string;
  match(re: RegExp, msg: string): string;
  name(): string;
}

const UNITS: Record<UnitDim, readonly string[]> = {
  sec: ['s', 'ms'],
  ms: ['ms', 's'],
  hz: ['hz', 'khz'],
  db: ['db'],
  lufs: ['lufs', 'db'],
  cents: ['cents', 'st'],
  st: ['st', 'cents'],
  raw: ['', '%'],
  any: [],
};

export const readNumberAndUnit = (
  cursor: UnitCursor,
): { readonly num: string; readonly unit?: string } => {
  const numStr = cursor.match(/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/, 'expected number');
  const suf = readAshfoxUnitSuffix(cursor.source, cursor.offset);
  if (!suf) return { num: numStr };
  cursor.offset = suf.next;
  return { num: numStr, unit: suf.unit };
};

export const convertUnitValue = (
  value: string,
  unit: string | undefined,
  dim: UnitDim,
  fail: (msg: string) => never,
): number | SoundDecimal => {
  const units = UNITS[dim];
  if (dim === 'any') return scaleDecimal(value, '', '', fail);
  if (!unit && dim !== 'raw') return fail(`unit required for ${dim}`);
  if (units.includes(unit ?? '')) return scaleDecimal(value, unit ?? '', units[0]!, fail);
  const suggestion = soundDidYouMean(unit!, units);
  return fail(`unit "${unit}" is invalid for ${dim}${suggestion}`);
};

export const parseUnitScalar = (
  cursor: UnitCursor,
  dim: UnitDim,
): number | SoundDecimal | ParamValue => {
  const next = cursor.peek();
  if (next === '{') cursor.fail('sound.legacy-syntax: bracketed object syntax removed in ashfox 1');
  if (/^[a-zA-Z_]/.test(next)) {
    const w = cursor.name();
    return cursor.params.has(w)
      ? { $param: w, $dim: dim }
      : cursor.fail(`unexpected identifier "${w}"`);
  }
  const { num, unit } = readNumberAndUnit(cursor);
  return convertUnitValue(num, unit, dim, (m) => cursor.fail(m));
};
