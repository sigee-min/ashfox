import { declarationSchemas } from '../program/syntax/schemas';
import type { SpriteFinish } from './contract';
import { readNum, spriteBlock, spriteEnum, type RecordValue } from './readHelp';

type Bounds = readonly [min: number, max: number];

const UNIT: Bounds = [0, 1];

/** Bounds every number a pack declares for one finish. */
export const readFinish = (
  file: string,
  record: RecordValue,
  pointer: string,
  id: string,
): SpriteFinish => {
  const number = (raw: unknown, key: string, [min, max]: Bounds = UNIT) =>
    readNum(file, raw, `${pointer}/${key}`, min, max);
  const group = <K extends string>(
    key: 'highlight' | 'bevel' | 'spine' | 'band',
    bounds: Readonly<Record<K, Bounds>>,
  ) => {
    const at = `${pointer}/${key}`;
    const block = spriteBlock(file, record[key], at, declarationSchemas.sprite[key]);
    const numbers = Object.entries<Bounds>(bounds).map(
      ([name, range]) => [name, number(block[name], `${key}/${name}`, range)] as const,
    );
    return { block, values: Object.fromEntries(numbers) as Record<K, number> };
  };
  const bevel = (): SpriteFinish['bevel'] => {
    const { block, values } = group('bevel', { depth: UNIT });
    const at = `${pointer}/bevel/profile`;
    return { profile: spriteEnum(file, block.profile, at, ['linear', 'round']), ...values };
  };
  const { highlight, transmission, facet, spine, band } = record;
  return {
    id,
    ...(highlight !== undefined && {
      highlight: group('highlight', { power: [1, 128], strength: UNIT, tint: UNIT }).values,
    }),
    ...(transmission !== undefined && { transmission: number(transmission, 'transmission') }),
    ...(facet !== undefined && { facet: number(facet, 'facet') }),
    ...(record.bevel !== undefined && { bevel: bevel() }),
    ...(spine !== undefined && {
      spine: group('spine', { spread: UNIT, tilt: UNIT, glint: UNIT, rim: UNIT }).values,
    }),
    ...(band !== undefined && {
      band: group('band', { groove: UNIT, spread: [0.01, 1], tone: [-4, 4] }).values,
    }),
  };
};
