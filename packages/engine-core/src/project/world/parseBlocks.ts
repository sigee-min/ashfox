import { worldFields } from '../../../../library/sdk/language/world';
import { splitBlockSubBlocks } from './parseExtra';
import type { AshfoxBlock, AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import {
  WORLD_TERRAIN_EDGES,
  type WorldErosionSpec,
  type WorldHydrologySpec,
  type WorldTerrainEdge,
  type WorldTerrainSpec,
} from './contract';
import {
  computeWorldBaseStep,
  WORLD_GRID_MAX_SAMPLES,
  WORLD_HORIZON_MAX_COLUMNS,
  WORLD_MAX_TERRAIN_COLUMNS,
  WORLD_TERRAIN_SIZE_MAX,
  WORLD_TERRAIN_SIZE_MIN,
} from './limits';
import {
  readWorldBlock,
  readBool,
  readEnum,
  readNonNeg,
  readNum,
  readPositiveNum,
  readWorldHeight,
} from './parseSpec';
import { failWorld } from './failure';

/** Parsed terrain block before world-level edge fallback resolution. */
export interface ParsedTerrainBlock extends Omit<WorldTerrainSpec, 'edge'> {
  readonly edge?: WorldTerrainEdge;
}

const readNonNegFactor = (
  exprs: Map<string, AshfoxExpr>,
  key: string,
  def: number,
  file: string,
): number => {
  const expr = exprs.get(key);
  if (!expr) return def;
  return expr.kind === 'boolean' ? (expr.value ? def : 0) : readNonNeg(expr, file, key);
};

const parseErosionBlock = (block: AshfoxBlock | null, file: string): WorldErosionSpec => {
  if (!block) return { hydraulic: 0.5, thermal: 0.35 };
  const { exprs } = readWorldBlock(block, file, worldFields.erosion);
  return {
    hydraulic: readNonNegFactor(exprs, 'hydraulic', 0.5, file),
    thermal: readNonNegFactor(exprs, 'thermal', 0.35, file),
  };
};

const parseHydrologyBlock = (block: AshfoxBlock | null, file: string): WorldHydrologySpec => {
  if (!block) return { rivers: 4, lakes: 1 };
  const { exprs } = readWorldBlock(block, file, worldFields.hydrology);
  return {
    rivers: readNonNegFactor(exprs, 'rivers', 4, file),
    lakes: readNonNegFactor(exprs, 'lakes', 1, file),
  };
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
  const expr = exprs.get('chunk_quads');
  const chunkQuads = expr ? Math.round(readPositiveNum(expr, file, 'chunk_quads')) : defaultQuads;
  if (chunkQuads < 4 || chunkQuads > 128 || chunkQuads % 4 !== 0) {
    return failWorld(file, stmt.span, 'chunk_quads divisible by 4 in [4, 128]', String(chunkQuads));
  }
  return chunkQuads;
};

const assertTerrainMeshBudget = (
  size: number,
  chunkSize: number,
  chunksPerAxis: number,
  chunkQuads: number,
  exprs: Map<string, AshfoxExpr>,
  blockSpan: AshfoxNamedBlock['span'],
  file: string,
): void => {
  const samples = chunksPerAxis * chunkQuads + 1;
  if (samples > WORLD_GRID_MAX_SAMPLES) {
    failWorld(
      file,
      exprs.get('chunk_quads')?.span ?? exprs.get('chunk_size')?.span ?? blockSpan,
      `heightfield of at most ${WORLD_GRID_MAX_SAMPLES} samples per axis (chunks per axis * chunk_quads + 1)`,
      `${chunksPerAxis} * ${chunkQuads} + 1 = ${samples}`,
    );
  }
  const columns = size / computeWorldBaseStep(size, chunkSize, samples);
  if (columns > WORLD_MAX_TERRAIN_COLUMNS) {
    failWorld(
      file,
      exprs.get('chunk_size')?.span ?? exprs.get('size')?.span ?? blockSpan,
      `terrain mesh of at most ${WORLD_MAX_TERRAIN_COLUMNS} columns per axis (raise chunk_size above 64 or lower size)`,
      `${columns} columns`,
    );
  }
};

/** Parses a `world` terrain block including chunking budgets, erosion, and hydrology. */
export const parseTerrainBlock = (stmt: AshfoxNamedBlock, file: string): ParsedTerrainBlock => {
  const { exprs, get, opt, subs } = splitBlockSubBlocks(
    stmt.block,
    worldFields.terrain,
    file,
    stmt.span,
  );
  const size = get('size', 512, (e) => readPositiveNum(e, file, 'terrain size'));
  if (size < WORLD_TERRAIN_SIZE_MIN || size > WORLD_TERRAIN_SIZE_MAX) {
    failWorld(
      file,
      exprs.get('size')?.span ?? stmt.span,
      `terrain size in [${WORLD_TERRAIN_SIZE_MIN}, ${WORLD_TERRAIN_SIZE_MAX}] (horizon budget ${WORLD_HORIZON_MAX_COLUMNS} columns per axis)`,
      String(size),
    );
  }
  const chunkSize = get('chunk_size', Math.min(128, size), (e) =>
    readPositiveNum(e, file, 'chunk_size'),
  );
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
  assertTerrainMeshBudget(size, chunkSize, chunksPerAxis, chunkQuads, exprs, stmt.span, file);
  const seaLevel = get('sea_level', 0, (e) => readWorldHeight(e, file, 'sea_level'));
  const oceanFloor = get('ocean_floor', seaLevel - 24, (e) =>
    readWorldHeight(e, file, 'ocean_floor'),
  );
  if (oceanFloor >= seaLevel) {
    return failWorld(file, stmt.span, 'ocean_floor < sea_level', `${oceanFloor} >= ${seaLevel}`);
  }
  const edge = opt('edge', (e) => readEnum(e, WORLD_TERRAIN_EDGES, file, 'terrain edge'));
  return {
    size,
    chunkSize,
    streaming: get('streaming', false, (e) => readBool(e, file)),
    seaLevel,
    oceanFloor,
    seed: get('seed', 1, (e) => Math.round(readNum(e, file))),
    chunkQuads,
    ...(edge !== undefined ? { edge } : {}),
    erosion: parseErosionBlock(subs.get('erosion') ?? null, file),
    hydrology: parseHydrologyBlock(subs.get('hydrology') ?? null, file),
  };
};
