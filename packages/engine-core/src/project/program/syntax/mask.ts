import {
  normalizeShapeBlock,
  SHAPE_KEYS_BY_KIND,
  MASK_KINDS,
} from '../../../textures/shape/source';
import { TEXTURE_MAX_RESOLUTION } from '../../../textures/limits';
import { freeze, deepFreeze } from '../../../immutable';
import type { MaskPrimitive, Point } from '../../../textures/shape/contract';
import { readShape } from '../../../textures/shape/readShape';
import { SpriteInputError } from '../../sprite/contract';
import type { ProgramExpr, ProgramTextureMask, ProgramTextureReader as Reader } from './shared';

const invalid = (reader: Reader, message: string): never => {
  reader.fail('program.invalid-mask', message);
  return reader.abort();
};

const numeric = (
  reader: Reader,
  value: ProgramExpr,
  unit: 'degree' | 'texel' | 'plain',
): number => {
  if (value.kind === 'unary')
    return (value.operator === '-' ? -1 : 1) * numeric(reader, value.operand, unit);
  if (value.kind !== 'number' || value.unit !== unit)
    return invalid(reader, 'Expected a ' + unit + ' literal in mask.');
  return Number(value.numerator) / Number(value.denominator);
};

export const pair = (reader: Reader, value: ProgramExpr): Point => {
  if (value.kind !== 'vector' || value.values.length !== 2)
    return invalid(reader, 'Expected two mask coordinates in px.');
  return [numeric(reader, value.values[0]!, 'texel'), numeric(reader, value.values[1]!, 'texel')];
};

const repeat = (reader: Reader) => {
  reader.take();
  const props = reader.block(() => reader.property('repeat'));
  const count = props.find((p) => p.name === 'count');
  const step = props.find((p) => p.name === 'step');
  if (props.length !== 2 || !count || !step)
    return invalid(reader, 'Repeat requires count and step.');
  const n = numeric(reader, count.value, 'plain');
  if (!Number.isInteger(n) || n < 1 || n > 64)
    return invalid(reader, 'Repeat count must be 1 to 64.');
  return { count: n, step: pair(reader, step.value) };
};

const properties = (reader: Reader) => {
  const fields = new Map<string, ProgramExpr>();
  let copies: ReturnType<typeof repeat> | undefined;
  reader.block(() => {
    if (reader.checkWord('repeat')) {
      if (copies) invalid(reader, 'Duplicate repeat.');
      copies = repeat(reader);
      return;
    }
    const prop = reader.property('mask');
    if (fields.has(prop.name)) invalid(reader, 'Duplicate mask field ' + prop.name);
    fields.set(prop.name, prop.value);
  });
  return { fields, ...(copies ?? { count: 1, step: [0, 0] as const }) };
};

const option = (
  reader: Reader,
  fields: Map<string, ProgramExpr>,
  key: string,
  fallback: string,
) => {
  const value = fields.get(key);
  fields.delete(key);
  if (!value) return fallback;
  if (value.kind !== 'name') return invalid(reader, 'Expected a name for ' + key);
  return value.value;
};

const fieldValue = (reader: Reader, key: string, value: ProgramExpr): unknown => {
  if (key === 'points' && value.kind === 'vector') return value.values.map((v) => pair(reader, v));
  if (key === 'cap' && value.kind === 'name') return value.value;
  if (key === 'points') return numeric(reader, value, 'plain');
  if (['rotate', 'start_deg', 'end_deg'].includes(key)) return numeric(reader, value, 'degree');
  return numeric(reader, value, 'texel');
};

const recordFor = (reader: Reader, kind: string, fields: Map<string, ProgramExpr>) => {
  const type = kind === 'path' ? 'bezier' : kind;
  const record: Record<string, unknown> = Object.create(null);
  for (const [key, value] of fields) {
    if (!SHAPE_KEYS_BY_KIND[type]?.includes(key))
      invalid(reader, 'Unexpected ' + kind + ' property ' + key);
    record[key] = ['from', 'to', 'at', 'size'].includes(key)
      ? pair(reader, value)
      : fieldValue(reader, key, value);
  }
  return normalizeShapeBlock(type, record, (expected, actual) =>
    invalid(reader, 'Expected ' + expected + ', got ' + actual),
  );
};

export const readPrimitive = (
  reader: Reader,
  takeFill?: (fill: ProgramExpr | undefined) => void,
): MaskPrimitive => {
  const kind = reader.word('Expected a mask primitive.');
  if (!MASK_KINDS.has(kind)) return invalid(reader, 'Unknown mask primitive ' + kind);
  const id = reader.name('Expected a mask shape name.');
  const { fields, count, step } = properties(reader);
  if (takeFill) {
    takeFill(fields.get('fill'));
    fields.delete('fill');
  }
  const mode = option(reader, fields, 'mode', 'add');
  const mirror = option(reader, fields, 'mirror', '');
  if (mode !== 'add' && mode !== 'subtract' && mode !== 'intersect')
    return invalid(reader, 'Expected add, subtract or intersect.');
  if (mirror !== '' && mirror !== 'x' && mirror !== 'y')
    return invalid(reader, 'Expected mirror x or y.');
  const raw = recordFor(reader, kind, fields);
  try {
    return {
      id,
      mode,
      mirror: mirror || 'none',
      count,
      step,
      shape: readShape('', raw, TEXTURE_MAX_RESOLUTION, TEXTURE_MAX_RESOLUTION, id),
    };
  } catch (error) {
    if (!(error instanceof SpriteInputError)) throw error;
    return invalid(reader, error.message);
  }
};

export const readMaskShapes = (reader: Reader): readonly MaskPrimitive[] => {
  const names = new Set<string>();
  const shapes = reader.block(() => {
    const entry = readPrimitive(reader);
    if (names.has(entry.id)) invalid(reader, 'Duplicate mask shape ' + entry.id);
    names.add(entry.id);
    return entry;
  });
  if (!shapes.length || shapes.length > 32) invalid(reader, 'Expected 1 to 32 mask shapes.');
  return deepFreeze(shapes);
};

export const readMask = (reader: Reader): ProgramTextureMask => {
  const { start } = reader.take().span;
  if (reader.current().value === '=') {
    reader.take();
    const source = reader.qualified();
    reader.finish();
    return freeze({ kind: 'mask', source, span: { start, end: reader.finishEnd().end } });
  }
  const shapes = readMaskShapes(reader);
  return freeze({
    kind: 'mask',
    source: { kind: 'inline', shapes },
    span: { start, end: reader.blockEnd().end },
  });
};
