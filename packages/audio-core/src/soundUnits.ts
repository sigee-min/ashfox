import { scaleDecimal, type SoundDecimal } from './scalar';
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
