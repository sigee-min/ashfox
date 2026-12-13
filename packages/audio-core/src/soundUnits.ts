import { decimalTooLong, decimalLimitMessage, scaleDecimal, type SoundDecimal } from './scalar';
import { readAshfoxUnitSuffix } from '@ashfox/internal-contracts';
import { choices, type DiagnosticDetails } from '@ashfox/internal-contracts';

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
  fail(message: string, hint?: string, details?: DiagnosticDetails, code?: string): never;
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
  if (decimalTooLong(numStr)) {
    cursor.offset -= numStr.length;
    cursor.fail(decimalLimitMessage);
  }
  const suf = readAshfoxUnitSuffix(cursor.source, cursor.offset);
  if (!suf) return { num: numStr };
  cursor.offset = suf.next;
  return { num: numStr, unit: suf.unit };
};

export const convertUnitValue = (
  value: string,
  unit: string | undefined,
  dim: UnitDim,
  fail: (msg: string, details?: DiagnosticDetails) => never,
): number | SoundDecimal => {
  const units = UNITS[dim];
  if (dim === 'any') return scaleDecimal(value, '', '', fail);
  if (!unit && dim !== 'raw') return fail(`unit required for ${dim}`);
  if (units.includes(unit ?? '')) return scaleDecimal(value, unit ?? '', units[0]!, fail);
  return fail(`unit "${unit}" is invalid for ${dim}`, choices(unit!, units));
};

export const parseUnitScalar = (
  cursor: UnitCursor,
  dim: UnitDim,
): number | SoundDecimal | ParamValue => {
  const next = cursor.peek();
  if (next === '{')
    cursor.fail(
      'bracketed object syntax removed in ashfox 1',
      undefined,
      undefined,
      'sound.legacy-syntax',
    );
  if (/^[a-zA-Z_]/.test(next)) {
    const w = cursor.name();
    return cursor.params.has(w)
      ? { $param: w, $dim: dim }
      : cursor.fail(`unexpected identifier "${w}"`);
  }
  const { num, unit } = readNumberAndUnit(cursor);
  return convertUnitValue(num, unit, dim, (m, d) => cursor.fail(m, undefined, d));
};
