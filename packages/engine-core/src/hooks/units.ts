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

/** Shift in decimal so `1.001s` and `1001ms` land on the same double; `1.001 * 1000` does not. */
const shiftDecimal = (value: number, exponent: number): number => {
  const [mantissa, power = '0'] = String(value).split('e');
  return Number(`${mantissa}e${Number(power) + exponent}`);
};

/** Express a literal in `target`; plain literals adopt it, incompatible units yield `undefined`. */
export const convertHookNumber = (
  value: number,
  unit: HookNumberUnit,
  target: HookNumberUnit,
): number | undefined => {
  if (unit === 'plain' || unit === target) return value;
  const from = UNIT_SCALES[unit];
  const to = UNIT_SCALES[target];
  if (!from || !to || from.dimension !== to.dimension) return undefined;
  return shiftDecimal(value, from.exponent - to.exponent);
};
