import type { HookNumberUnit } from './contract';

interface UnitScale {
  readonly dimension: 'time' | 'frequency';
  /** Power of ten relating the unit to its dimension's base unit. */
  readonly exponent: number;
}

const UNIT_SCALES: Readonly<Partial<Record<HookNumberUnit, UnitScale>>> = {
  second: { dimension: 'time', exponent: 0 },
  ms: { dimension: 'time', exponent: -3 },
  hz: { dimension: 'frequency', exponent: 0 },
  khz: { dimension: 'frequency', exponent: 3 },
};

/** Shift in decimal before rounding so `1.0000000000000001s` and `1000.0000000000001ms` match. */
const shiftDecimal = (value: number | string, exponent: number): number => {
  if (typeof value === 'number' && !Number.isFinite(value)) return value;
  const [mantissa, power = '0'] = String(value).split(/e/i);
  const scaled = Number(`${mantissa}e${Number(power) + exponent}`);
  return scaled === 0 ? 0 : scaled;
};

/** Express a literal in `target`; plain literals adopt it, incompatible units yield `undefined`. */
export const convertHookNumber = (
  value: number | string,
  unit: HookNumberUnit,
  target: HookNumberUnit,
): number | undefined => {
  if (unit === 'plain' || unit === target) {
    const parsed = typeof value === 'number' ? value : Number(value);
    return parsed === 0 ? 0 : parsed;
  }
  const from = UNIT_SCALES[unit];
  const to = UNIT_SCALES[target];
  if (!from || !to || from.dimension !== to.dimension) return undefined;
  return shiftDecimal(value, from.exponent - to.exponent);
};
