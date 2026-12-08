import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import { emitChunkArchTrims } from './worldArchTrims';
import { emitDistantWindows } from './worldWindowLod';
import { emitWorldGlass } from './worldWindows';
import { stampWorldArchBlocks } from './worldArchBlocks';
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
import {
  attenuateSkyLightUnderLeaves,
  emitLeafBlockMesh,
  type LeafBlockMeshBuffer,
} from './worldLeafBlocks';
import { fillDownsampledColumnScratch, type RegionDownsample } from './worldPyramid';
import { emitChunkSubVoxels } from './worldSubVoxel';
import { stampWorldTreeBlocks } from './worldTreeBlocks';
import { stampUrbanCurbProfile, stampVolumeTerrainDetails } from './worldVolDetail';
import { stageCoarseFeatures } from './worldCoarseFeatures';
import { propagateVolumeSkyLight } from './worldVolPyramid';
import { emitWaterSurfaceFromArrays } from './worldWater';

export interface VoxelRegionMesh {
  /** Single 2D-greedy-meshed opaque pure-voxel mesh (`1` draw call): terrain, caves, bridges, walls, buildings, tree trunks & branches. */
  readonly terrain: TerrainMeshBuffers;
  readonly windows: TerrainMeshBuffers;
  readonly trimCount: number;
  readonly water: GreedyMeshBuffers | null;
  readonly flora: FloraMeshBuffer | null;
  readonly leaves: LeafBlockMeshBuffer | null;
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
  windows: TerrainMeshBuffers,
): LeafBlockMeshBuffer | null => {
  const staged = stageCoarseFeatures(product, scratch, originX, originZ, n, stepM, downsample);
  const { volume } = staged;
  if (staged.kind === 'chunk') attenuateSkyLightUnderLeaves(volume, staged.leaves);
  emitBitboardGreedyMesh(volume, product, terrain, 8, false);
  if (staged.kind === 'horizon') return null;
  emitDistantWindows(product, volume, windows);
  return emitLeafBlockMesh(volume, staged.leaves, product.source.terrain.seed);
};

const emitFineVolumeMesh = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  n: number,
  actualStep: number,
  terrain: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
): {
  readonly overhangColliders: readonly OverhangColliderBox[];
  readonly trimCount: number;
  readonly leaves: LeafBlockMeshBuffer | null;
} => {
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
  stampUrbanCurbProfile(vol, scratch);
  const leafVol = stampWorldTreeBlocks(vol, product, scratch);
  propagateVolumeSkyLight(vol, product);
  attenuateSkyLightUnderLeaves(vol, leafVol);
  emitBitboardGreedyMesh(vol, product, terrain, 8, true);
  emitChunkSubVoxels(emitWorldGlass(vol, terrain, windows), product, terrain);
  const trimCount = emitChunkArchTrims(product, terrain, windows, {
    minX: originX,
    maxX: originX + n * actualStep,
    minZ: originZ,
    maxZ: originZ + n * actualStep,
  });
  return {
    overhangColliders: vol.overhangColliders,
    trimCount,
    leaves: emitLeafBlockMesh(vol, leafVol, product.source.terrain.seed),
  };
};

/** Builds one 3D bitboard greedy-meshed pure-voxel region's terrain/arch/tree mesh, leaf blocks, water, flora, and colliders. */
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
  const windows = createTerrainMeshBuffers();
  const fineOrCoarse = downsample
    ? {
        leaves: emitLodVolumeMesh(
          product,
          scratch,
          originX,
          originZ,
          n,
          actualStep,
          downsample,
          terrain,
          windows,
        ),
        overhangColliders: [],
        trimCount: 0,
      }
    : emitFineVolumeMesh(product, scratch, originX, originZ, n, actualStep, terrain, windows);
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
  return { terrain, windows, ...fineOrCoarse, water, flora };
};
