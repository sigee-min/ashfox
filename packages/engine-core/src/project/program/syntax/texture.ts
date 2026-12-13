import { schemas, readFields, choice } from './modelReader';
import { stampDeclaration } from './stamp';
import type { ProgramTextureReader } from './shared';
import { freeze } from '../../../immutable';
import type { SourceSpan } from '../../source/contract';
import type {
  ChartBody,
  ProgramChartStatement,
  SourceChart,
  ProgramTextureChartFace,
  ProgramTextureGrain,
  ProgramTexturePalette,
  ProgramTexturePattern,
  ProgramTextureStampUse,
  ProgramTextureTone,
  SourceStatement,
} from './contract';

type ChartLayout = SourceChart['layout'];

type ChartScope = 'chart' | 'face';

const join = (left: SourceSpan, right: SourceSpan): SourceSpan =>
  Object.freeze({ start: left.start, end: right.end });

const grain = (reader: ProgramTextureReader): ProgramTextureGrain => {
  const start = reader.take();
  const algorithm = choice(reader, schemas.grainKind, 'algorithm', {
    span: reader.current().span,
    value: reader.word('Expected a grain algorithm.'),
  });
  const current = reader.current();
  if (current.kind !== 'symbol' || current.value !== '{') {
    reader.finish();
    return freeze({
      kind: 'grain',
      algorithm,
      seed: null,
      span: join(start.span, reader.finishEnd()),
    });
  }
  const properties = reader.block(() => reader.property('grain'));
  readFields(reader, schemas.grain, properties, start.span);
  return freeze({
    kind: 'grain',
    algorithm,
    seed: properties[0] ?? null,
    span: join(start.span, reader.blockEnd()),
  });
};

const tone = (reader: ProgramTextureReader): ProgramTextureTone => {
  const start = reader.take();
  const mode = choice(reader, schemas.tone, 'mode', {
    span: reader.current().span,
    value: reader.word('Expected a texture tone mode.'),
  });
  reader.finish();
  return freeze({
    kind: 'tone',
    mode,
    span: join(start.span, reader.finishEnd()),
  });
};

type Algorithm = ProgramTexturePattern['algorithm'];
const pattern = (
  reader: ProgramTextureReader,
  removals: Algorithm[] | null,
): ProgramTexturePattern | null => {
  const start = reader.take();
  const algorithm = choice(reader, schemas.pattern, 'algorithm', {
    span: reader.current().span,
    value: reader.word('Expected a pattern algorithm.'),
  });
  if (removals && reader.current().value === '=') {
    reader.take();
    choice(reader, schemas.removal, 'value', reader.take());
    reader.finish();
    removals.push(algorithm);
    return null;
  }
  const properties = reader.block(() => reader.property('pattern'));
  readFields(
    reader,
    schemas.patterns[algorithm]!,
    properties,
    start.span,
    'invalid-property',
    'texture.duplicate-property',
  );
  return freeze({
    kind: 'pattern',
    algorithm,
    properties: freeze(properties),
    span: join(start.span, reader.blockEnd()),
  });
};

const stampUse = (reader: ProgramTextureReader): ProgramTextureStampUse => {
  const start = reader.take();
  const id = reader.name('Expected a stamp name.');
  const properties = reader.block(() => reader.property('stamp'));
  readFields(
    reader,
    schemas.stamp,
    properties,
    start.span,
    'invalid-property',
    'texture.duplicate-property',
  );
  return freeze({
    kind: 'stamp',
    id,
    properties: freeze(properties),
    span: join(start.span, reader.blockEnd()),
  });
};

const chartFace = (
  reader: ProgramTextureReader,
  layout: ChartLayout,
  claimed: Set<string> | null,
): ProgramTextureChartFace => {
  const start = reader.take();
  const direction = choice(reader, schemas.direction, 'direction', {
    span: reader.current().span,
    value: reader.word('Expected a box face direction.'),
  });
  if (claimed?.has(direction))
    reader.fail(
      'program.duplicate-face',
      'Box chart face direction "' + direction + '" is declared more than once.',
      start,
    );
  claimed?.add(direction);
  if (layout === 'flat')
    reader.fail(
      'program.invalid-scope',
      'Face-local scopes are only allowed in box charts.',
      start,
    );
  const statements = reader.block(() => chartStatement(reader, layout, 'face', null));
  readFields(
    reader,
    schemas.face,
    statements.filter((s) => s.kind === 'property'),
    start.span,
    'invalid-property',
    'texture.duplicate-property',
  );
  return freeze({
    kind: 'face',
    direction,
    statements: freeze(statements),
    span: join(start.span, reader.blockEnd()),
  });
};

const chartStatement = (
  reader: ProgramTextureReader,
  layout: ChartLayout,
  scope: ChartScope,
  claimed: Set<string> | null,
): ProgramChartStatement => {
  if (scope === 'face' && reader.checkWord('pattern')) return pattern(reader, null)!;
  if (reader.checkWord('shade')) {
    reader.fail(
      'program.retired-syntax',
      'Texture shade is retired; use texture-level tone voxel.',
      reader.current(),
    );
    return reader.abort();
  }
  if (reader.checkWord('stamp')) {
    if (layout === 'box' && scope === 'chart')
      reader.fail(
        'program.invalid-scope',
        'Box charts require stamp placement inside a face-local scope.',
        reader.current(),
      );
    return stampUse(reader);
  }
  if (reader.checkWord('face')) {
    if (scope === 'face') {
      reader.fail('program.invalid-scope', 'Nested box face scopes are not allowed.');
    }
    return chartFace(reader, layout, claimed);
  }
  if (reader.checkWord('coverage')) {
    reader.fail(
      'program.retired-coverage',
      'Chart coverage digits have been removed. Use a mask.',
      reader.current(),
      'Use mask { … } or mask = alias.MaskName;',
    );
    return reader.abort();
  }
  if (reader.checkWord('mask')) {
    if (scope === 'face') reader.fail('program.invalid-scope', 'Masks belong to flat charts.');
    return reader.mask();
  }
  return reader.property(scope);
};

export const readChartBody = (
  reader: ProgramTextureReader,
  layout: ChartLayout,
  span: SourceSpan,
): ChartBody => {
  const parent = reader.current().value === ':' ? (reader.take(), reader.qualified()) : null;
  const directions = new Set<string>();
  const removals: Algorithm[] = [];
  const statements = reader
    .block(() =>
      reader.checkWord('pattern')
        ? pattern(reader, removals)
        : chartStatement(reader, layout, 'chart', directions),
    )
    .filter((s) => s !== null);
  readFields(
    reader,
    schemas.chart,
    statements.filter((s) => s.kind === 'property'),
    span,
    'invalid-property',
    'texture.duplicate-property',
  );
  return freeze({ parent, removals: freeze(removals), statements: freeze(statements) });
};

const chart = (reader: ProgramTextureReader): SourceChart => {
  const start = reader.take();
  const id = reader.name('Expected a chart name.');
  const actualLayout =
    reader.current().value === ':'
      ? 'box'
      : choice(reader, schemas.layout, 'layout', {
          span: reader.current().span,
          value: reader.word('Expected chart layout.'),
        });
  const body = readChartBody(reader, actualLayout, start.span);
  return freeze({
    kind: 'chart',
    id,
    layout: actualLayout,
    ...body,
    span: join(start.span, reader.blockEnd()),
  });
};

export const parseProgramTextureStatement = (reader: ProgramTextureReader): SourceStatement => {
  if (reader.checkWord('palette')) {
    const start = reader.take();
    const properties = reader.block(() => reader.property('palette'));
    readFields(
      reader,
      schemas.palette,
      properties,
      start.span,
      'invalid-property',
      'texture.duplicate-property',
    );
    return freeze({
      kind: 'palette',
      properties: freeze(properties),
      span: join(start.span, reader.blockEnd()),
    } satisfies ProgramTexturePalette);
  }
  if (reader.checkWord('chart')) return chart(reader);
  if (reader.checkWord('grain')) return grain(reader);
  if (reader.checkWord('tone')) return tone(reader);
  if (reader.checkWord('stamp')) return stampDeclaration(reader);
  if (reader.checkWord('shade')) {
    reader.fail(
      'program.retired-syntax',
      'Texture shade is retired; use texture-level tone voxel.',
      reader.current(),
    );
    return reader.abort();
  }
  return reader.property('texture');
};
