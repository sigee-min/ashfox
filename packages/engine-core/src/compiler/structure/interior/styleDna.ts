import type { StructureCatalog } from '../tiles/catalog';
import { assertClosedKeys } from '@ashfox/internal-contracts';
import type { StyleDna } from './contract';
import type { InteriorRoomOp } from '../../../project/structure/interiorDef';
import { StructureInputError } from '../../../project/structure/contract';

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

export const resolveStyleDna = (
  catalog: StructureCatalog,
  input: unknown,
  source?: InteriorRoomOp['dnaSource'],
): StyleDna => {
  const fail = (pointer: string, expected: string, actual: unknown): never => {
    const detail = { pointer, expected, actual: String(actual) };
    if (source)
      throw new StructureInputError({ ...source, ...detail, code: 'structure.invalid-style' });
    throw new InteriorContractError(detail);
  };
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return fail('style_dna', 'object', input);
  const rec = input as Record<string, unknown>;
  const keys = ['arch', 'furn', 'mood', 'organic'];
  assertClosedKeys(rec, keys, (key) => fail('style_dna.' + key, keys.join(' | '), key));
  const styleKey = (key: string, value: unknown) => {
    if (typeof value !== 'string' || !catalog.styles.has(value))
      return fail('style_dna.' + key, [...catalog.styles.keys()].join(' | '), value);
    return value;
  };
  const arch = styleKey('arch', rec.arch);
  const furn = styleKey('furn', rec.furn ?? arch);
  const base = catalog.style(arch);
  const mood = rec.mood ?? base.mood;
  if (typeof mood !== 'string' || !catalog.moods.includes(mood))
    return fail('style_dna.mood', catalog.moods.join(' | '), mood);
  const organic = rec.organic ?? base.organic;
  if (typeof organic !== 'number' || !Number.isFinite(organic) || organic < 0 || organic > 1)
    return fail('style_dna.organic', 'number in [0, 1]', organic);
  return { arch, furn, mood, organic };
};
