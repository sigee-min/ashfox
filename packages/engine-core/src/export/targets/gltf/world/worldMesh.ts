import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import { stampHorizonVolumeSkylines, stampWorldArchBlocks } from './worldArchBlocks';
import {
  createTerrainMeshBuffers,
  type GreedyMeshBuffers,
  type TerrainMeshBuffers,
} from './worldBuffer';
import { buildChunkVoxelVolume } from './worldChunkVolume';
import type { OverhangColliderBox } from './worldColliders';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  type ChunkColumnScratch,
} from './worldColumns';
import { buildChunkFloraMesh, type FloraMeshBuffer } from './worldFlora';
import { emitBitboardGreedyMesh } from './worldGreedyMesh';
import { fillDownsampledColumnScratch, type RegionDownsample } from './worldPyramid';
import { emitChunkSubVoxels } from './worldSubVoxel';
import { stampVolumeTerrainDetails } from './worldVolDetail';
import { downsampleChunkVolume, propagateVolumeSkyLight } from './worldVolPyramid';
import { emitWaterSurfaceFromArrays } from './worldWater';

export interface VoxelRegionMesh {
  /** Single 2D-greedy-meshed opaque pure-voxel mesh (`1` draw call): terrain, caves, bridges, walls, buildings. */
  readonly terrain: TerrainMeshBuffers;
  readonly water: GreedyMeshBuffers | null;
  readonly flora: FloraMeshBuffer | null;
  readonly overhangColliders: readonly OverhangColliderBox[];
}

interface VoxelRegionOptions {
  readonly downsample?: RegionDownsample;
  readonly scratch?: ChunkColumnScratch;
  readonly reuseScratch?: boolean;
  readonly settings?: AshfoxSettingsOverride;
}

const fillRegionScratch = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  stepM: number,
  n: number,
  options: VoxelRegionOptions,
): ChunkColumnScratch => {
  const cellCount = (n + 2) * (n + 2);
  const scratch = ensureChunkColumnScratch(options.scratch ?? null, cellCount);
  if (options.reuseScratch && options.scratch) return scratch;
  if (options.downsample) {
    fillDownsampledColumnScratch(product, originX, originZ, stepM, n, options.downsample, scratch);
  } else {
    fillChunkColumnScratch(product, originX, originZ, stepM, n, scratch);
  }
  return scratch;
};

const emitLodVolumeMesh = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  n: number,
  stepM: number,
  downsample: RegionDownsample,
  terrain: TerrainMeshBuffers,
): void => {
  const factor = Math.max(1, Math.round(stepM / downsample.baseStepM));
  const exactFactor = Math.abs(stepM - factor * downsample.baseStepM) < 1e-6;
  if (downsample.mode !== 'min' && exactFactor && factor > 1 && factor <= 4 && n * factor <= 64) {
    const n0 = n * factor;
    const scratch0 = ensureChunkColumnScratch(null, (n0 + 2) * (n0 + 2));
    fillChunkColumnScratch(product, originX, originZ, downsample.baseStepM, n0, scratch0);
    const vol0 = buildChunkVoxelVolume(
      product,
      scratch0,
      originX,
      originZ,
      n0,
      downsample.baseStepM,
      factor,
    );
    stampWorldArchBlocks(vol0, product);
    const vol = downsampleChunkVolume(vol0, scratch, product, factor);
    emitBitboardGreedyMesh(vol, product, terrain, 8, false);
    return;
  }
  const vol = buildChunkVoxelVolume(
    product,
    scratch,
    originX,
    originZ,
    n,
    stepM,
    1,
    undefined,
    downsample.layerM,
    downsample.mode === 'min',
  );
  if (downsample.mode === 'min') stampHorizonVolumeSkylines(vol, product);
  else stampWorldArchBlocks(vol, product, true);
  propagateVolumeSkyLight(vol, product);
  emitBitboardGreedyMesh(vol, product, terrain, 8, false);
};

const emitFineVolumeMesh = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  n: number,
  actualStep: number,
  terrain: TerrainMeshBuffers,
): readonly OverhangColliderBox[] => {
  const vol = buildChunkVoxelVolume(
    product,
    scratch,
    originX,
    originZ,
    n,
    actualStep,
    1,
    undefined,
    1,
  );
  stampVolumeTerrainDetails(vol, product, scratch);
  stampWorldArchBlocks(vol, product);
  propagateVolumeSkyLight(vol, product);
  emitBitboardGreedyMesh(vol, product, terrain, 8, true);
  emitChunkSubVoxels(vol, product, terrain);
  return vol.overhangColliders;
};

/** Builds one 3D bitboard greedy-meshed pure-voxel region's terrain/arch PBR mesh, water, flora, and colliders. */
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
  let overhangColliders: readonly OverhangColliderBox[] = [];
  if (downsample) {
    emitLodVolumeMesh(product, scratch, originX, originZ, n, actualStep, downsample, terrain);
  } else {
    overhangColliders = emitFineVolumeMesh(
      product,
      scratch,
      originX,
      originZ,
      n,
      actualStep,
      terrain,
    );
  }
  const water = emitWaterSurfaceFromArrays(
    product,
    scratch.heights,
    scratch.waterTops,
    n,
    originX,
    originZ,
    actualStep,
    scratch.visited,
    downsample?.mode !== 'min',
    downsample,
  );
  const flora = downsample
    ? null
    : buildChunkFloraMesh(
        product,
        scratch,
        originX,
        originZ,
        actualStep,
        n,
        resolved.world.floraDensity,
      );
  return { terrain, water, flora, overhangColliders };
};
