import { ASHFOX_UNIT_SUFFIXES, suggestClosest } from '@ashfox/internal-contracts';

export const ASHFOX_UNITS: readonly string[] = ASHFOX_UNIT_SUFFIXES;

const UNIT_TRAPS: Readonly<Record<string, string>> = Object.freeze({
  sec: 's',
  secs: 's',
  second: 's',
  seconds: 's',
  msec: 'ms',
  msecs: 'ms',
  millisecond: 'ms',
  milliseconds: 'ms',
  degree: 'deg',
  degrees: 'deg',
  unit: 'u',
  units: 'u',
  pixel: 'px',
  pixels: 'px',
  block: 'b',
  blocks: 'b',
  hertz: 'hz',
  decibel: 'db',
  decibels: 'db',
  semitone: 'st',
  semitones: 'st',
  cent: 'cents',
  pct: '%',
  percent: '%',
  ratio: '%',
});

/** Suggests a valid ashfox 1 numeric unit for an unrecognized suffix. */
export const suggestUnit = (
  rawUnit: string,
  allowed: Iterable<string> = ASHFOX_UNITS,
): string | null => {
  const allowedList = [...allowed].filter(Boolean);
  const trap = UNIT_TRAPS[rawUnit.toLowerCase()];
  if (trap && allowedList.includes(trap)) return trap;
  return suggestClosest(rawUnit, allowedList, 2);
};

export const snakeDetails = (actual: string, snake: string | null) => ({
  actual,
  expected: { type: 'snake_case' },
  ...(snake && { suggestions: [snake] }),
});

/** Returns a standardized CLI documentation hint for a domain. */
export const docsHint = (domain: string): string => `Hint: run 'ashfox docs ${domain}'`;
