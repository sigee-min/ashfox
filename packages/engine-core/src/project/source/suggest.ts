export { ASHFOX_UNITS, suggestUnit } from '@ashfox/internal-contracts/program';
export const snakeDetails = (actual: string, snake: string | null) => ({
  actual,
  expected: { type: 'snake_case' },
  ...(snake && { suggestions: [snake] }),
});

/** Returns a standardized CLI documentation hint for a domain. */
export const docsHint = (domain: string): string => `Hint: run 'ashfox docs ${domain}'`;
