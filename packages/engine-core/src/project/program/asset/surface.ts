import { schemas, readFields, choice } from '../syntax/modelReader';
import { readStampBody } from '../syntax/stamp';
import { readMask, readMaskShapes } from '../syntax/mask';
import {
  NEUTRAL_GRAIN,
  type GrainCell,
  type GrainRelief,
  type GrainTone,
  type SourceTexture,
  type SourceStatement,
} from '../syntax/contract';
import { parseProgramTextureStatement, readChartBody } from '../syntax/texture';
import type { ProgramTextureReader } from '../syntax/shared';
import type {
  AssetStyleDecl,
  AssetStampDecl,
  AssetMaskDecl,
  AssetGrainDecl,
  AssetChartAbiDecl,
  AssetPropertyDecl,
  AssetSurfaceContractDecl,
  AssetSurfaceDecl,
} from './contract';

import {
  join,
  propertyValue,
  readBraced,
  readProperties,
  readProperty,
  readSingleEntry,
  type AssetReader,
} from './parserSupport';

const textureReader = (reader: AssetReader): ProgramTextureReader => ({
  ...reader,
  mask() {
    return readMask(this);
  },
  qualified: () => reader.qualified('Expected texture resource name.'),
  fail: (code, message, token, hint) =>
    reader.fail(code.replace(/^(?:model|program)\./, 'asset.'), message, token, hint),
  property: () => readProperty(reader),
});

export const parseStamp = (reader: AssetReader, exported: boolean): AssetStampDecl => {
  const start = reader.expectWord('resource', 'Expected resource.');
  const id = reader.id('Expected resource name.');
  reader.expect(':', 'Expected a resource type.');
  reader.expectWord('stamp', 'Expected resource type.');
  const texture = textureReader(reader);
  const parameters: string[] = [];
  const body = readStampBody(texture, parameters);
  return Object.freeze({
    kind: 'stamp',
    exported,
    id: id.value,
    parameters,
    body,
    span: join(start.span, reader.blockEnd()),
  });
};

export const parseMask = (reader: AssetReader, exported: boolean): AssetMaskDecl => {
  const start = reader.expectWord('resource', 'Expected resource.');
  const id = reader.id('Expected resource name.');
  reader.expect(':', 'Expected a resource type.');
  reader.expectWord('mask', 'Expected resource type.');
  const shapes = readMaskShapes(textureReader(reader));
  return Object.freeze({
    kind: 'mask',
    exported,
    id: id.value,
    shapes,
    span: join(start.span, reader.blockEnd()),
  });
};
/** Reads `<keyword> <operation> { ... }` and returns the raw operation block. */
const readGrainOperation = (reader: AssetReader) => {
  const start = reader.take();
  const operation = reader.id('Expected a grain operation.');
  return { start, operation, values: readProperties(reader, 'grain operation') };
};

const readGrainTone = (reader: AssetReader): GrainTone => {
  const { start, operation, values } = readGrainOperation(reader);
  const kind = choice(reader, schemas.grainTone, 'algorithm', operation);
  const read = <K extends keyof typeof schemas.grainTones>(key: K) =>
    readFields(reader, schemas.grainTones[key], values, start.span, 'invalid-grain');
  const need = <T>(value: T | undefined): T => value ?? reader.abort();
  const cell = (value: readonly number[] | undefined) => need(value) as GrainCell;
  if (kind === 'cluster') {
    const fields = read(kind);
    return { kind, cell: cell(fields.cell), midCell: cell(fields.mid_cell) };
  }
  if (kind === 'blur') {
    const fields = read(kind);
    return { kind, radius: cell(fields.radius), salt: need(fields.salt), cut: need(fields.cut) };
  }
  const { cell: size, salt, cut, checker = false } = read(kind);
  return { kind, cell: cell(size), salt: need(salt), cut: need(cut), checker };
};

const readGrainRelief = (reader: AssetReader): GrainRelief => {
  const { start, operation, values } = readGrainOperation(reader);
  const kernel = choice(reader, schemas.grainRelief, 'algorithm', operation);
  const fields = readFields(reader, schemas.grainReliefFields, values, start.span, 'invalid-grain');
  const { scale = 1, octaves = 3, axis = 'u' } = fields;
  return { kernel, scale, octaves, axis };
};

export const parseGrain = (reader: AssetReader, exported: boolean): AssetGrainDecl => {
  const start = reader.expectWord('resource', 'Expected resource.');
  const id = reader.id('Expected resource name.');
  reader.expect(':', 'Expected a resource type.');
  reader.expectWord('grain', 'Expected resource type.');
  const properties: AssetPropertyDecl[] = [];
  let tone: GrainTone | null = null;
  let relief: GrainRelief | null = null;
  const duplicate = 'asset.invalid-grain';
  const close = readBraced(reader, 'a grain resource', () => {
    if (reader.checkWord('tone'))
      tone = readSingleEntry(reader, tone, duplicate, 'A grain has one tone.', () =>
        readGrainTone(reader),
      );
    else if (reader.checkWord('relief'))
      relief = readSingleEntry(reader, relief, duplicate, 'A grain has one relief.', () =>
        readGrainRelief(reader),
      );
    else if (reader.assignment()) properties.push(readProperty(reader));
    else reader.scopeError('grain resource');
  });
  const fields = readFields(reader, schemas.grainResource, properties, start.span);
  return Object.freeze({
    kind: 'grain',
    exported,
    id: id.value,
    recipe: Object.freeze({
      tone,
      relief: relief ?? NEUTRAL_GRAIN.relief,
      normalStrength: fields.normal_strength ?? NEUTRAL_GRAIN.normalStrength,
    }),
    span: join(start.span, close.span),
  });
};

export const parseStyle = (reader: AssetReader, exported: boolean): AssetStyleDecl => {
  const start = reader.take();
  const id = reader.id('Expected a style name.');
  const body = readChartBody(textureReader(reader), start.span, true);
  return Object.freeze({
    kind: 'style',
    exported,
    id: id.value,
    ...body,
    span: join(start.span, reader.blockEnd()),
  });
};
const readTexture = (reader: AssetReader): SourceTexture => {
  const start = reader.expectWord('texture', 'Expected texture.');
  const id = reader.name('Expected a texture name.');
  const texture = textureReader(reader);
  const statements = reader.block<SourceStatement>(() => parseProgramTextureStatement(texture));
  readFields(
    reader,
    schemas.texture,
    statements.filter((s) => s.kind === 'property'),
    start.span,
    'texture.unknown-property',
    'texture.duplicate-property',
  );
  return Object.freeze({
    kind: 'texture',
    id,
    statements: Object.freeze(statements),
    span: join(start.span, reader.blockEnd()),
  });
};

const readChartAbi = (reader: AssetReader): AssetChartAbiDecl => {
  const start = reader.expectWord('chart', 'Expected chart.');
  const id = reader.id('Expected chart name.');
  const values = readProperties(reader, 'surface chart');
  const { coverage, layout } = readFields(reader, schemas.chartAbi, values, id.span);
  return Object.freeze({
    kind: 'chart-abi',
    id: id.value,
    layout: layout ?? reader.abort(),
    size: propertyValue(values, 'size') ?? null,
    coverage: coverage ?? reader.abort(),
    span: join(start.span, reader.prevSpan()),
  });
};

interface MaterialState {
  material: AssetSurfaceContractDecl['material'];
  materialSeen: boolean;
  materialProperties?: AssetPropertyDecl[];
}

const readMaterial = (
  reader: AssetReader,
  state: MaterialState,
  ownerLabel: string,
  allowPbrBlock = false,
): void => {
  const start = reader.expectWord('material', 'Expected material.');
  if (state.materialSeen) {
    reader.failSpan(
      'asset.duplicate-material',
      ownerLabel + ' may contain only one material.',
      start.span,
    );
  }
  state.materialSeen = true;
  if (allowPbrBlock && (reader.check('{') || reader.current().kind === 'identifier')) {
    if (reader.current().kind === 'identifier') {
      const mode = reader.id('Expected material mode opaque, cutout, or double.');
      state.material = choice(reader, schemas.surface, 'material', mode);
    }
    const props = readProperties(reader, 'surface material');
    readFields(reader, schemas.material, props, start.span);
    state.materialProperties = [...props];
    return;
  }
  reader.expect('=', 'Expected = after material.');
  const value = reader.expression();
  reader.finish();
  state.material =
    readFields(reader, schemas.surface, [{ name: 'material', value, span: value.span }], start.span)
      .material ?? null;
};

interface SurfaceContractState extends MaterialState {
  readonly charts: AssetChartAbiDecl[];
}

const readSurfaceContractEntry = (reader: AssetReader, state: SurfaceContractState): void => {
  if (reader.checkWord('chart')) state.charts.push(readChartAbi(reader));
  else if (reader.checkWord('material')) readMaterial(reader, state, 'A surface contract');
  else reader.scopeError('surface contract');
};

interface SurfaceState extends MaterialState {
  texture: SourceTexture | null;
  textureSeen: boolean;
}

const readSurfaceEntry = (reader: AssetReader, state: SurfaceState): void => {
  if (reader.checkWord('texture')) {
    if (state.textureSeen) {
      reader.failSpan(
        'asset.duplicate-texture',
        'A surface may contain only one texture.',
        reader.current().span,
      );
    }
    state.textureSeen = true;
    state.texture = readTexture(reader);
  } else if (reader.checkWord('material')) readMaterial(reader, state, 'A surface', true);
  else reader.scopeError('surface');
};

export const parseSurfaceContract = (
  reader: AssetReader,
  exported: boolean,
): AssetSurfaceContractDecl => {
  const start = reader.expectWord('resource', 'Expected resource.');
  const id = reader.id('Expected resource name.');
  reader.expect(':', 'Expected a resource type.');
  reader.expectWord('surface_contract', 'Expected resource type.');
  const state: SurfaceContractState = {
    charts: [],
    material: null,
    materialSeen: false,
  };
  const close = readBraced(reader, 'a surface contract', () =>
    readSurfaceContractEntry(reader, state),
  );
  return Object.freeze({
    kind: 'surface-contract',
    exported,
    id: id.value,
    charts: Object.freeze(state.charts),
    material: state.material,
    span: join(start.span, close.span),
  });
};

export const parseSurface = (reader: AssetReader, exported: boolean): AssetSurfaceDecl => {
  const start = reader.expectWord('surface', 'Expected surface.');
  const id = reader.id('Expected a surface name.');
  const contract = reader.match(':') ? reader.qualified('Expected surface contract name.') : null;
  const state: SurfaceState = {
    texture: null,
    textureSeen: false,
    material: null,
    materialSeen: false,
    materialProperties: [],
  };
  const close = readBraced(reader, 'a surface', () => readSurfaceEntry(reader, state));
  return Object.freeze({
    kind: 'surface',
    exported,
    id: id.value,
    contract,
    texture: state.texture,
    material: state.material,
    ...(state.materialProperties && state.materialProperties.length > 0
      ? { materialProperties: Object.freeze(state.materialProperties) }
      : {}),
    span: join(start.span, close.span),
  });
};
