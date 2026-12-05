import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import { ATLAS_TILE_ORIENTABLE, ATLAS_TILE_UV_RECTS, atlasVariantSlot } from './worldAtlas';
import { blockOrientation, blockVariant, orientTileLocal, worldBlockHash } from './worldBlockHash';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  type ChunkColumnScratch,
} from './worldColumns';
import { emitCaveInteriorQuads, emitExplicitBridgeGeometry } from './worldFeatures';
import { emitVillagePlinthGeometry } from './worldPlinth';
import { chunkLodSteps } from './worldBorder';
import { RISER_DIRS, emitRiserLine, type RiserGrid } from './worldRisers';
import {
  createTerrainMeshBuffers,
  pushTerrainQuad,
  type GreedyMeshBuffers,
  type TerrainMeshBuffers,
} from './worldBuffer';
import { emitWaterSurfaceFromArrays } from './worldWater';
import { fillDownsampledColumnScratch, type RegionDownsample } from './worldPyramid';
import { pushMacroTopQuad, type MacroUvFrame } from './worldMacro';
import { aoQuadUv1, computeTopCornerAo } from './worldTerrainAo';
import { buildChunkFloraMesh, type FloraMeshBuffer } from './worldFlora';

// Atlas UVs of one whole tile at the top-quad corners (x0z0, x0z1, x1z1, x1z0) under an orientation.
const TOP_CORNERS = [0, 0, 0, 1, 1, 1, 1, 0] as const;

const fillTileUv = (uv: number[], slot: number, orientation: number): void => {
  const off = slot * 4;
  const u0 = ATLAS_TILE_UV_RECTS[off]!;
  const v0 = ATLAS_TILE_UV_RECTS[off + 1]!;
  const du = ATLAS_TILE_UV_RECTS[off + 2]! - u0;
  const dv = ATLAS_TILE_UV_RECTS[off + 3]! - v0;
  for (let c = 0; c < 8; c += 2) {
    const [ra, rb] = orientTileLocal(TOP_CORNERS[c]!, TOP_CORNERS[c + 1]!, orientation);
    uv[c] = u0 + du * ra;
    uv[c + 1] = v0 + dv * rb;
  }
};

/**
 * Top faces: one quad per mesh cell, each a whole atlas tile (one block at LOD0). The tile's
 * variant and orientation come from the world block hash of the cell's minimum-corner block at
 * `h - 1`, so a block looks the same whichever chunk or LOD grid emits it.
 */
const emitCellTopFaces = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: TerrainMeshBuffers,
  uvRotateGround = true,
  computeAo = true,
): void => {
  const uv = new Array<number>(8);
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const idx = z * n + x;
      const h = scratch.heights[idx]!;
      const albedoSlot = scratch.slots[idx]!;
      const [bx, bz] = [originX + x * stepM, originZ + z * stepM];
      const hash = worldBlockHash(bx, h - 1, bz, scratch.seed);
      const orientation =
        uvRotateGround && ATLAS_TILE_ORIENTABLE[albedoSlot] === 1 ? blockOrientation(hash) : 0;
      fillTileUv(uv, atlasVariantSlot(albedoSlot, blockVariant(hash)), orientation);
      const [x1, z1] = [bx + stepM, bz + stepM];
      const ao = computeAo
        ? computeTopCornerAo(product, scratch, n, originX, originZ, stepM, x, z)
        : undefined;
      pushTerrainQuad(
        buf,
        [bx, h, bz, bx, h, z1, x1, h, z1, x1, h, bz],
        [0, 1, 0],
        uv,
        ao ? ao.uv1 : aoQuadUv1(1),
        ao?.flip,
      );
    }
  }
};

/** Coarse tops: one quad per cell, UV-mapped onto the chunk's macro texture (`worldMacro.ts`). */
const emitMacroTopFaces = (
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  frame: MacroUvFrame,
  buf: TerrainMeshBuffers,
): void => {
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const [bx, bz] = [originX + x * stepM, originZ + z * stepM];
      pushMacroTopQuad(buf, frame, bx, bz, bx + stepM, bz + stepM, scratch.heights[z * n + x]!);
    }
  }
};

const appendRegionFeatures = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  terrain: TerrainMeshBuffers,
): void => {
  for (const b of product.bridges) {
    emitExplicitBridgeGeometry(b, terrain, originX, originZ, spanM, product);
  }
  for (const cave of product.caves) {
    emitCaveInteriorQuads(cave, terrain, originX, originZ, spanM);
  }
  for (const s of product.settlements) {
    for (const plinth of s.village?.plinths ?? []) {
      emitVillagePlinthGeometry(plinth, terrain, originX, originZ, spanM);
    }
  }
};

export interface VoxelRegionMesh {
  /** Atlas-textured faces: tops (unless `tops` holds them), walls, caves and bridges. */
  readonly terrain: TerrainMeshBuffers;
  /** Macro-textured tops of a coarse chunk LOD, or null when the atlas tops sit in `terrain`. */
  readonly tops: TerrainMeshBuffers | null;
  readonly water: GreedyMeshBuffers | null;
  readonly flora: FloraMeshBuffer | null;
}

/** How a region derives its cells and textures its tops; all optional (LOD0 by default). */
interface VoxelRegionOptions {
  readonly downsample?: RegionDownsample;
  readonly macroTops?: MacroUvFrame;
  readonly scratch?: ChunkColumnScratch;
  readonly reuseScratch?: boolean;
  readonly settings?: AshfoxSettingsOverride;
}

/**
 * Builds a region's PBR voxel terrain mesh: one top quad per cell, side walls cut on the world
 * grid (with strata, lips, cave cuts and explicit bridges), and the greedy water surface. Walls on
 * the region border follow the min-wall rule against every chunk LOD of the neighbour. Without
 * `downsample` every cell samples its own column (LOD0); with it the cells are derived from the
 * LOD0 block grid (the coarse chunk LODs and the horizon). `macroTops` moves the tops into their
 * own buffer, mapped onto the chunk macro texture instead of one atlas tile per cell.
 */
const emitRegionTerrain = (
  grid: RiserGrid,
  macroTops: VoxelRegionOptions['macroTops'],
  tops: TerrainMeshBuffers | null,
  terrain: TerrainMeshBuffers,
  uvRotateGround: boolean,
  fullDetail: boolean,
): void => {
  const { product, scratch, n, originX, originZ, stepM } = grid;
  if (tops && macroTops) emitMacroTopFaces(scratch, n, originX, originZ, stepM, macroTops, tops);
  else
    emitCellTopFaces(
      product,
      scratch,
      n,
      originX,
      originZ,
      stepM,
      terrain,
      uvRotateGround,
      fullDetail,
    );
  for (const d of RISER_DIRS) {
    for (let u = 0; u < n; u += 1) emitRiserLine(grid, d, u, terrain);
  }
  if (fullDetail) appendRegionFeatures(product, originX, originZ, n * stepM, terrain);
};

const fillRegionScratch = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  actualStep: number,
  n: number,
  options: VoxelRegionOptions,
): ChunkColumnScratch => {
  const scratch = ensureChunkColumnScratch(options.scratch ?? null, n * n);
  if (options.downsample) {
    fillDownsampledColumnScratch(
      product,
      originX,
      originZ,
      actualStep,
      n,
      options.downsample,
      scratch,
    );
  } else if (!options.reuseScratch || !options.scratch) {
    fillChunkColumnScratch(product, originX, originZ, actualStep, n, scratch);
  }
  return scratch;
};

const buildRegionWater = (
  grid: RiserGrid,
  downsample: RegionDownsample | undefined,
): GreedyMeshBuffers | null =>
  emitWaterSurfaceFromArrays(
    grid.product,
    grid.scratch.heights,
    grid.scratch.waterTops,
    grid.n,
    grid.originX,
    grid.originZ,
    grid.stepM,
    grid.scratch.visited,
    downsample?.mode !== 'min',
    downsample,
  );

export const buildVoxelRegionMesh = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  stepM: number,
  options: VoxelRegionOptions = {},
): VoxelRegionMesh => {
  const { downsample, macroTops } = options;
  const n = Math.max(1, Math.round(spanM / stepM));
  const actualStep = spanM / n;
  const scratch = fillRegionScratch(product, originX, originZ, actualStep, n, options);
  const resolved = options.settings ? resolveSettings(options.settings) : DEFAULT_ASHFOX_SETTINGS;
  const terrain = createTerrainMeshBuffers();
  const tops = macroTops ? createTerrainMeshBuffers() : null;
  const grid: RiserGrid = {
    product,
    scratch,
    n,
    originX,
    originZ,
    stepM: actualStep,
    lod0Step: chunkLodSteps(product.heightfield)[0]!,
    layerM: downsample?.layerM ?? actualStep,
    quantized: downsample?.mode === 'ceilMax',
  };
  emitRegionTerrain(
    grid,
    macroTops,
    tops,
    terrain,
    resolved.blocks.uvRotateGround,
    downsample?.mode !== 'min',
  );
  return {
    terrain,
    tops,
    water: buildRegionWater(grid, downsample),
    flora: downsample
      ? null
      : buildChunkFloraMesh(
          product,
          scratch,
          originX,
          originZ,
          actualStep,
          n,
          resolved.world.floraDensity,
        ),
  };
};
