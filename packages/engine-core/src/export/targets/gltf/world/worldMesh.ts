import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import { emitExplicitBridgeGeometry } from './worldFeatures';
import { emitVillagePlinthGeometry } from './worldPlinth';
import { emitSettlementInfraGeometry } from './worldSettleMesh';
import { emitSubterraneanProfileProps } from './worldSubProps';
import { chunkLodSteps } from './worldBorder';
import { RISER_DIRS, emitWatertightCaveCaps, type RiserGrid } from './worldRisers';
import {
  createTerrainMeshBuffers,
  type GreedyMeshBuffers,
  type TerrainMeshBuffers,
} from './worldBuffer';
import { emitWaterSurfaceFromArrays } from './worldWater';
import { fillDownsampledColumnScratch, type RegionDownsample } from './worldPyramid';
import { buildChunkFloraMesh, type FloraMeshBuffer } from './worldFlora';
import { convertSheetQuadsToArray, emitGreedyRisers, emitGreedyTopFaces } from './worldGreedyMesh';
import { emitChunkOverhangs, type OverhangColliderBox } from './worldOverhangs';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  type ChunkColumnScratch,
} from './worldColumns';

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
  const featureStartVert = terrain.positions.length / 3;
  for (const s of product.settlements) {
    for (const plinth of s.village?.plinths ?? []) {
      emitVillagePlinthGeometry(plinth, terrain, originX, originZ, spanM);
    }
  }
  emitSettlementInfraGeometry(product.settlements, terrain, originX, originZ, spanM);
  convertSheetQuadsToArray(terrain, featureStartVert);
  emitSubterraneanProfileProps(product, originX, originZ, spanM, terrain);
};

export interface VoxelRegionMesh {
  /** Single 2D-greedy-meshed opaque terrain mesh (`1` draw call): tops, risers, overhangs, bridges, plinths, caves. */
  readonly terrain: TerrainMeshBuffers;
  readonly water: GreedyMeshBuffers | null;
  readonly flora: FloraMeshBuffer | null;
  readonly overhangColliders: readonly OverhangColliderBox[];
}

/** How a region derives its cells; all optional (LOD0 greedy-meshed by default). */
interface VoxelRegionOptions {
  readonly downsample?: RegionDownsample;
  readonly scratch?: ChunkColumnScratch;
  readonly reuseScratch?: boolean;
  readonly settings?: AshfoxSettingsOverride;
}

const emitAllRisersAndTerrain = (
  grid: RiserGrid,
  terrain: TerrainMeshBuffers,
  fullDetail: boolean,
): readonly OverhangColliderBox[] => {
  const { product, scratch, n, originX, originZ, stepM } = grid;
  emitGreedyTopFaces(product, scratch, n, originX, originZ, stepM, terrain, fullDetail);
  for (const d of RISER_DIRS) {
    for (let u = 0; u < n; u += 1) emitGreedyRisers(grid, d, u, terrain);
  }
  emitWatertightCaveCaps(grid, terrain);
  if (!fullDetail) return [];
  const overhangs = emitChunkOverhangs(product, scratch, n, originX, originZ, stepM, terrain);
  appendRegionFeatures(product, originX, originZ, n * stepM, terrain);
  return overhangs;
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

/** Builds one 2D greedy-meshed region's PBR voxel terrain, water, flora, and overhang boxes. */
export const buildVoxelRegionMesh = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  stepM: number,
  options: VoxelRegionOptions = {},
): VoxelRegionMesh => {
  const { downsample } = options;
  const n = Math.max(1, Math.round(spanM / stepM));
  const actualStep = spanM / n;
  const scratch = fillRegionScratch(product, originX, originZ, actualStep, n, options);
  const resolved = options.settings ? resolveSettings(options.settings) : DEFAULT_ASHFOX_SETTINGS;
  const terrain = createTerrainMeshBuffers();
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
  const overhangColliders = emitAllRisersAndTerrain(grid, terrain, downsample?.mode !== 'min');
  return {
    terrain,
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
    overhangColliders,
  };
};
