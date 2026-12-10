import type { AshfoxBlock, AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import { assertClosedChoice, assertClosedProps } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import {
  DEFAULT_LOOK_PRESET,
  LOOK_PRESET_IDS,
  type LookPresetId,
} from '../../../../../library/sdk/spec/look';
import type {
  WorldErosionSpec,
  WorldLookSpec,
  WorldHydrologySpec,
  WorldTerrainEdge,
  WorldTerrainSpec,
} from './contract';
import { WORLD_MAX_TERRAIN_COLUMNS } from './limits';
import { parseCloudsBlock, parseValleyMistBlock, splitBlockSubBlocks } from './parseExtra';
import {
  collectWorldProps,
  failWorld,
  readAngleDeg,
  readBool,
  readColorHex,
  readIdent,
  readNum,
  readPositiveNum,
  readTerrainEdge,
  readWorldHeight,
  recordWorldProp,
} from './parseSpec';
import { assertTerrainMeshBudget, assertTerrainSize } from './terrainBudget';

const TERRAIN_KEYS = new Set([
  'size',
  'chunk_size',
  'streaming',
  'sea_level',
  'ocean_floor',
  'seed',
  'chunk_quads',
  'edge',
]);

/** Parsed terrain block before world-level edge fallback resolution. */
export interface ParsedTerrainBlock extends Omit<WorldTerrainSpec, 'edge'> {
  readonly edge?: WorldTerrainEdge;
}

const EROSION_KEYS = new Set(['hydraulic', 'thermal']);
const HYDROLOGY_KEYS = new Set(['rivers', 'lakes']);
const LOOK_KEYS = new Set(['preset', 'sun_elevation', 'sun_azimuth', 'fog_color', 'fog_density']);

/** Look preset reference before the world's imports bind a design alias to its module. */
export type ParsedLookPresetRef =
  | { readonly kind: 'std'; readonly id: LookPresetId }
  | { readonly kind: 'design'; readonly alias: string; readonly design: string };

/** Parsed `look` block; `parse.ts` binds a design preset to its import. */
export interface ParsedLookBlock extends Omit<WorldLookSpec, 'preset'> {
  readonly preset: ParsedLookPresetRef;
}

const readLookPreset = (expr: AshfoxExpr, file: string): ParsedLookPresetRef => {
  if (expr.kind === 'path' && expr.segments.length === 2) {
    return { kind: 'design', alias: expr.segments[0]!, design: expr.segments[1]! };
  }
  const id = assertClosedChoice(
    readIdent(expr, file, 'look preset'),
    LOOK_PRESET_IDS,
    file,
    expr.span,
    'look preset',
    failWorld,
  );
  return { kind: 'std', id };
};

/** The look of a world without a `look` block: the default std preset, no overrides. */
export const defaultLookBlock = (span: SourceSpan): ParsedLookBlock => ({
  preset: { kind: 'std', id: DEFAULT_LOOK_PRESET },
  span,
});

/** Parses a `world` look block: a preset plus sun, fog, clouds and valley-mist overrides. */
export const parseLookBlock = (stmt: AshfoxNamedBlock, file: string): ParsedLookBlock => {
  const { exprs, subs } = splitBlockSubBlocks(
    stmt.block,
    LOOK_KEYS,
    ['clouds', 'valley_mist'],
    file,
  );
  const fogExpr = exprs.get('fog_density');
  const fogDensity = fogExpr ? readNum(fogExpr, file) : undefined;
  if (fogDensity !== undefined && (!Number.isFinite(fogDensity) || fogDensity < 0)) {
    return failWorld(file, fogExpr!.span, 'fog_density >= 0', String(fogDensity));
  }
  const elevation = exprs.get('sun_elevation');
  const azimuth = exprs.get('sun_azimuth');
  const fogColor = exprs.get('fog_color');
  const clouds = subs.get('clouds');
  const mist = subs.get('valley_mist');
  const overrides = {
    ...(elevation ? { sunElevationDeg: readAngleDeg(elevation, file) } : {}),
    ...(azimuth ? { sunAzimuthDeg: readAngleDeg(azimuth, file) } : {}),
    ...(fogColor ? { fogColor: readColorHex(fogColor, file) } : {}),
    ...(fogDensity !== undefined ? { fogDensity } : {}),
    ...(clouds ? { clouds: parseCloudsBlock(clouds, file) } : {}),
    ...(mist ? { valleyMist: parseValleyMistBlock(mist, file) } : {}),
  };
  const presetExpr = exprs.get('preset');
  if (!presetExpr) return failWorld(file, stmt.span, 'look preset', 'missing');
  return { preset: readLookPreset(presetExpr, file), span: presetExpr.span, ...overrides };
};

const readNonNegFactor = (
  exprs: Map<string, AshfoxExpr>,
  key: string,
  def: number,
  file: string,
): number => {
  const expr = exprs.get(key);
  if (!expr) return def;
  if (expr.kind === 'boolean') return expr.value ? def : 0;
  const val = readNum(expr, file);
  if (!Number.isFinite(val) || val < 0) return failWorld(file, expr.span, '>= 0', String(val));
  return val;
};

const parseErosionBlock = (block: AshfoxBlock | null, file: string): WorldErosionSpec => {
  if (!block) return { hydraulic: 0.5, thermal: 0.35 };
  const { exprs } = collectWorldProps(block, file, EROSION_KEYS);
  return {
    hydraulic: readNonNegFactor(exprs, 'hydraulic', 0.5, file),
    thermal: readNonNegFactor(exprs, 'thermal', 0.35, file),
  };
};

const parseHydrologyBlock = (block: AshfoxBlock | null, file: string): WorldHydrologySpec => {
  if (!block) return { rivers: 4, lakes: 1 };
  const { exprs } = collectWorldProps(block, file, HYDROLOGY_KEYS);
  return {
    rivers: readNonNegFactor(exprs, 'rivers', 4, file),
    lakes: readNonNegFactor(exprs, 'lakes', 1, file),
  };
};

const splitTerrainSubBlocks = (stmt: AshfoxNamedBlock, file: string) => {
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  let erosionBlock: AshfoxBlock | null = null;
  let hydrologyBlock: AshfoxBlock | null = null;
  for (const child of stmt.block.statements) {
    if (child.kind === 'assign') {
      recordWorldProp(exprs, spans, child, file);
    } else if (child.kind === 'named-block' && child.blockKind === 'erosion') {
      if (erosionBlock) failWorld(file, child.span, 'single erosion block', 'duplicate');
      erosionBlock = child.block;
    } else if (child.kind === 'named-block' && child.blockKind === 'hydrology') {
      if (hydrologyBlock) failWorld(file, child.span, 'single hydrology block', 'duplicate');
      hydrologyBlock = child.block;
    } else {
      failWorld(file, child.span, 'terrain property, erosion, or hydrology', child.kind);
    }
  }
  assertClosedProps(
    exprs.keys(),
    TERRAIN_KEYS,
    stmt.block.span,
    (k) => spans.get(k)!,
    file,
    failWorld,
  );
  return { exprs, erosionBlock, hydrologyBlock };
};

const readTerrainChunkQuads = (
  exprs: Map<string, AshfoxExpr>,
  size: number,
  chunkSize: number,
  chunksPerAxis: number,
  stmt: AshfoxNamedBlock,
  file: string,
): number => {
  const rawQuads = Math.max(
    4,
    Math.min(128, chunkSize, Math.floor(Math.min(size, WORLD_MAX_TERRAIN_COLUMNS) / chunksPerAxis)),
  );
  const defaultQuads = Math.max(4, Math.floor(rawQuads / 4) * 4);
  const chunkQuads = exprs.has('chunk_quads')
    ? Math.round(readPositiveNum(exprs.get('chunk_quads')!, file, 'chunk_quads'))
    : defaultQuads;
  if (chunkQuads < 4 || chunkQuads > 128 || chunkQuads % 4 !== 0) {
    return failWorld(file, stmt.span, 'chunk_quads divisible by 4 in [4, 128]', String(chunkQuads));
  }
  return chunkQuads;
};

/** Parses a `world` terrain block including chunking budgets, erosion, and hydrology. */
export const parseTerrainBlock = (stmt: AshfoxNamedBlock, file: string): ParsedTerrainBlock => {
  const { exprs, erosionBlock, hydrologyBlock } = splitTerrainSubBlocks(stmt, file);
  const size = exprs.has('size') ? readPositiveNum(exprs.get('size')!, file, 'terrain size') : 512;
  assertTerrainSize(size, exprs.get('size')?.span ?? stmt.span, file);
  const chunkSize = exprs.has('chunk_size')
    ? readPositiveNum(exprs.get('chunk_size')!, file, 'chunk_size')
    : Math.min(128, size);
  const chunksPerAxis = size / chunkSize;
  if (!Number.isInteger(chunksPerAxis) || chunksPerAxis < 1 || chunksPerAxis > 32) {
    return failWorld(
      file,
      exprs.get('chunk_size')?.span ?? stmt.span,
      'chunk_size dividing size into 1..32 chunks per axis',
      `${size}/${chunkSize}`,
    );
  }
  const chunkQuads = readTerrainChunkQuads(exprs, size, chunkSize, chunksPerAxis, stmt, file);
  assertTerrainMeshBudget(
    { size, chunkSize, chunksPerAxis, chunkQuads },
    {
      size: exprs.get('size')?.span,
      chunkSize: exprs.get('chunk_size')?.span,
      chunkQuads: exprs.get('chunk_quads')?.span,
      block: stmt.span,
    },
    file,
  );
  const seaLevel = exprs.has('sea_level')
    ? readWorldHeight(exprs.get('sea_level')!, file, 'sea_level')
    : 0;
  const oceanFloor = exprs.has('ocean_floor')
    ? readWorldHeight(exprs.get('ocean_floor')!, file, 'ocean_floor')
    : seaLevel - 24;
  if (oceanFloor >= seaLevel) {
    return failWorld(file, stmt.span, 'ocean_floor < sea_level', `${oceanFloor} >= ${seaLevel}`);
  }
  const edge = exprs.has('edge') ? readTerrainEdge(exprs.get('edge')!, file) : undefined;
  return {
    size,
    chunkSize,
    streaming: exprs.has('streaming') ? readBool(exprs.get('streaming')!, file) : false,
    seaLevel,
    oceanFloor,
    seed: exprs.has('seed') ? Math.round(readNum(exprs.get('seed')!, file)) : 1,
    chunkQuads,
    ...(edge !== undefined ? { edge } : {}),
    erosion: parseErosionBlock(erosionBlock, file),
    hydrology: parseHydrologyBlock(hydrologyBlock, file),
  };
};
