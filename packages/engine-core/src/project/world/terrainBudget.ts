import type { SourceSpan } from '../source/contract';
import {
  computeWorldBaseStep,
  WORLD_GRID_MAX_SAMPLES,
  WORLD_HORIZON_MAX_COLUMNS,
  WORLD_MAX_TERRAIN_COLUMNS,
  WORLD_TERRAIN_SIZE_MAX,
  WORLD_TERRAIN_SIZE_MIN,
} from './limits';
import { failWorld } from './parseSpec';

/** Rejects a `terrain size` whose horizon would not fit the build worker. */
export const assertTerrainSize = (size: number, span: SourceSpan, file: string): void => {
  if (size >= WORLD_TERRAIN_SIZE_MIN && size <= WORLD_TERRAIN_SIZE_MAX) return;
  failWorld(
    file,
    span,
    `terrain size in [${WORLD_TERRAIN_SIZE_MIN}, ${WORLD_TERRAIN_SIZE_MAX}] (horizon budget ${WORLD_HORIZON_MAX_COLUMNS} columns per axis)`,
    String(size),
  );
};

interface TerrainGrid {
  readonly size: number;
  readonly chunkSize: number;
  readonly chunksPerAxis: number;
  readonly chunkQuads: number;
}

interface TerrainSpans {
  readonly size: SourceSpan | undefined;
  readonly chunkSize: SourceSpan | undefined;
  readonly chunkQuads: SourceSpan | undefined;
  readonly block: SourceSpan;
}

/** Rejects heightfield and LOD0 chunk meshes beyond the budgets in `limits.ts`. */
export const assertTerrainMeshBudget = (
  grid: TerrainGrid,
  spans: TerrainSpans,
  file: string,
): void => {
  const samples = grid.chunksPerAxis * grid.chunkQuads + 1;
  if (samples > WORLD_GRID_MAX_SAMPLES) {
    failWorld(
      file,
      spans.chunkQuads ?? spans.chunkSize ?? spans.block,
      `heightfield of at most ${WORLD_GRID_MAX_SAMPLES} samples per axis (chunks per axis * chunk_quads + 1)`,
      `${grid.chunksPerAxis} * ${grid.chunkQuads} + 1 = ${samples}`,
    );
  }
  const columns = grid.size / computeWorldBaseStep(grid.size, grid.chunkSize, samples);
  if (columns > WORLD_MAX_TERRAIN_COLUMNS) {
    failWorld(
      file,
      spans.chunkSize ?? spans.size ?? spans.block,
      `terrain mesh of at most ${WORLD_MAX_TERRAIN_COLUMNS} columns per axis (raise chunk_size above 64 or lower size)`,
      `${columns} columns`,
    );
  }
};
