import { deepFreeze, freeze } from '../../../immutable';
import type { ProgramTextureStampDecl, StampBody, StampLayer } from './contract';
import type { ProgramTextureReader as Reader, ProgramNameExpr } from './shared';
import { pair, readPrimitive } from './mask';

const invalid = (reader: Reader, message: string): never => {
  reader.fail('program.invalid-stamp', message);
  return reader.abort();
};

const list = <T>(reader: Reader, read: () => T): readonly T[] => {
  const entries: T[] = [];
  if (reader.current().value === '(') {
    reader.take();
    if (reader.current().value !== ')') {
      entries.push(read());
      while (reader.current().value === ',') {
        reader.take();
        entries.push(read());
      }
    }
    reader.expect(')', 'Expected closing parenthesis.');
  }
  return freeze(entries);
};

const readLayer = (reader: Reader): StampLayer => {
  let fill: ProgramNameExpr | undefined;
  const primitive = readPrimitive(reader, (value) => {
    if (value?.kind === 'name') fill = value;
  });
  if (!fill) return invalid(reader, 'Each stamp shape requires a palette role as fill.');
  return { primitive, fill };
};

const readSize = (reader: Reader) => {
  const [width, height] = pair(reader, reader.property('stamp').value);
  if (![width, height].every((v) => Number.isSafeInteger(v) && v > 0) || width * height > 16384)
    invalid(reader, 'Stamp size must be positive integral px with at most 16384 texels.');
  return [width, height] as const;
};

const readColorParameters = (reader: Reader, parameters: string[]) => {
  const names = new Set(parameters);
  reader.take();
  reader.block(() => {
    const name = reader.name('Expected stamp parameter.');
    if (names.has(name)) invalid(reader, 'Duplicate stamp parameter ' + name);
    reader.expect('=', 'Expected parameter type.');
    if (reader.word('Expected color.') !== 'color')
      invalid(reader, 'Stamp parameters require color.');
    reader.finish();
    names.add(name);
    parameters.push(name);
  });
};
export const readStampBody = (reader: Reader, parameters?: string[]): StampBody => {
  const layers: StampLayer[] = [];
  const names = new Set<string>();
  let width = 0,
    height = 0;
  reader.block(() => {
    if (parameters && reader.checkWord('params')) {
      readColorParameters(reader, parameters);
      return;
    }
    if (reader.checkWord('pixels')) {
      reader.fail(
        'program.retired-pixels',
        'Stamp pixel strings have been removed.',
        reader.current(),
        'Use size and named shapes with fill.',
      );
      return reader.abort();
    }
    if (reader.checkWord('size')) {
      if (width) invalid(reader, 'Duplicate stamp size.');
      [width, height] = readSize(reader);
      return;
    }
    const layer = readLayer(reader);
    if (names.has(layer.primitive.id))
      invalid(reader, 'Duplicate stamp layer ' + layer.primitive.id);
    names.add(layer.primitive.id);
    layers.push(layer);
  });
  if (!width || !layers.length) invalid(reader, 'Stamp requires size and named shapes.');
  return deepFreeze({ kind: 'inline' as const, width, height, layers });
};

export const stampDeclaration = (reader: Reader): ProgramTextureStampDecl => {
  const { start } = reader.take().span;
  const id = reader.name('Expected a stamp name.');
  if (reader.current().value !== '=') {
    const source = readStampBody(reader);
    return freeze({ kind: 'stamp-decl', id, source, span: { start, end: reader.blockEnd().end } });
  }
  reader.take();
  const target = reader.qualified();
  const args = list(reader, () => {
    const value = reader.expression();
    if (value.kind !== 'name') return invalid(reader, 'Expected a palette role.');
    return value;
  });
  reader.finish();
  return deepFreeze({
    kind: 'stamp-decl' as const,
    id,
    source: { kind: 'reference' as const, target, args },
    span: { start, end: reader.finishEnd().end },
  });
};
