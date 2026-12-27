import { join, readBraced, type AssetReader } from './parserSupport';
import type { AssetFacePatch } from './contract';
import type { ProgramExpr } from '../syntax/contract';

const rows = (reader: AssetReader) => {
  reader.expect('=', 'Expected = before patch rows.');
  reader.expect('[', 'Expected a list of pixel rows.');
  const values: string[] = [];
  do {
    const token = reader.current();
    if (token.kind !== 'string') {
      reader.fail('asset.invalid-geometry-property', 'Expected a quoted pixel row.');
      reader.abort();
    }
    values.push(reader.take().value);
  } while (reader.match(','));
  reader.expect(']', 'Expected ] after patch rows.');
  reader.finish();
  return values;
};

export const readFacePatch = (reader: AssetReader): AssetFacePatch => {
  const start = reader.take();
  const id = reader.id().value;
  const fields = new Set<string>();
  let face = '';
  let at: ProgramExpr | undefined;
  let initial: string | undefined;
  const frames: { key: string; rows: string[] }[] = [];
  const fail = (message: string): never => {
    reader.fail('asset.invalid-geometry-property', message, start);
    return reader.abort();
  };
  const close = readBraced(reader, 'patch', () => {
    const field = reader.id().value;
    if (field === 'variant') {
      const key = reader.id().value;
      if (fields.has('/' + key)) fail('Duplicate patch variant.');
      fields.add('/' + key);
      reader.expect('{', 'Expected { before variant rows.');
      reader.expectWord('rows', 'Expected variant rows.');
      frames.push({ key, rows: rows(reader) });
      reader.expect('}', 'Expected } after variant rows.');
      return;
    }
    if (fields.has(field)) fail('Duplicate patch field.');
    fields.add(field);
    if (field === 'rows') {
      frames.push({ key: '', rows: rows(reader) });
      return;
    }
    reader.expect('=', 'Expected = after patch field.');
    if (field === 'face') face = reader.id().value;
    else if (field === 'at') at = reader.expression();
    else if (field === 'paired')
      reader.expectWord('second', 'Expected second for staggered motion.');
    else if (field === 'initial') initial = reader.id().value;
    else fail('Expected face, at, rows, initial, paired or variant.');
    reader.finish();
  });
  if (!face || !at) return fail('A patch requires face and at.');
  if (
    fields.has('rows')
      ? frames.length !== 1 || initial !== undefined
      : !initial || !fields.has('/' + initial)
  )
    return fail('Use rows or named variants with a declared initial key.');
  const width = frames[0]!.rows[0]!.length;
  const height = frames[0]!.rows.length;
  if (
    !width ||
    frames.some((f) => f.rows.length !== height || f.rows.some((r) => r.length !== width))
  )
    fail('Patch rows must form equal nonempty rectangles.');
  return {
    id,
    face,
    at,
    initial: initial ?? '',
    second: fields.has('paired'),
    frames,
    span: join(start.span, close.span),
  };
};
