import { assertClosedKeys } from '@ashfox/internal-contracts';
import {
  STYLE_DNA_ARCHES,
  STYLE_DNA_MOODS,
  type StyleDna,
  type StyleDnaArch,
  type StyleDnaMood,
} from './contract';

export class InteriorContractError extends Error {
  constructor(
    readonly detail: Readonly<{
      pointer: string;
      expected: string;
      actual: string;
    }>,
  ) {
    super(`${detail.pointer}: expected ${detail.expected}; got ${detail.actual}`);
    this.name = 'InteriorContractError';
  }
}

export const DEFAULT_ORGANIC_BY_ARCH: Readonly<Record<StyleDnaArch, number>> = {
  rustic: 0.75,
  japanese: 0.1,
  modern: 0.15,
  scifi: 0.2,
  gothic: 0.45,
  desert: 0.35,
  industrial: 0.4,
  nordic: 0.25,
};

export const DEFAULT_MOOD_BY_ARCH: Readonly<Record<StyleDnaArch, StyleDnaMood>> = {
  rustic: 'warm_hearth',
  japanese: 'zen_daylight',
  modern: 'minimal_bright',
  scifi: 'cyber_neon',
  gothic: 'arcane_dusk',
  desert: 'sunbaked_ochre',
  industrial: 'warm_hearth',
  nordic: 'minimal_bright',
};

const failContract = (pointer: string, expected: string, actual: unknown): never => {
  throw new InteriorContractError({
    pointer,
    expected,
    actual: String(actual),
  });
};

const isClosedEnum = <T extends string>(value: unknown, allowed: readonly T[]): value is T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value);

const assertClosedStyleKeys = (
  record: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  pointer: string,
): void =>
  assertClosedKeys(record, allowed, (key) =>
    failContract(`${pointer}.${key}`, `one of [${allowed.join(', ')}]`, key),
  );

const readEnumField = <T extends string>(
  value: unknown,
  allowed: readonly T[],
  pointer: string,
): T => (isClosedEnum(value, allowed) ? value : failContract(pointer, allowed.join(' | '), value));

export const parseClosedStyleDna = (input: unknown, pointer = 'style_dna'): StyleDna => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return failContract(pointer, 'object', input);
  }
  const rec = input as Record<string, unknown>;
  assertClosedStyleKeys(rec, ['arch', 'furn', 'mood', 'organic'], pointer);
  const arch = readEnumField(rec.arch, STYLE_DNA_ARCHES, `${pointer}.arch`);
  const furn = readEnumField(rec.furn ?? arch, STYLE_DNA_ARCHES, `${pointer}.furn`);
  const mood = readEnumField(
    rec.mood ?? DEFAULT_MOOD_BY_ARCH[arch],
    STYLE_DNA_MOODS,
    `${pointer}.mood`,
  );
  const organic = rec.organic ?? DEFAULT_ORGANIC_BY_ARCH[arch];
  if (typeof organic !== 'number' || !Number.isFinite(organic) || organic < 0 || organic > 1) {
    return failContract(`${pointer}.organic`, 'number in [0, 1]', organic);
  }
  return { arch, furn, mood, organic };
};
