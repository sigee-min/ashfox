import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import { emitChunkArchTrims } from './worldArchTrims';
import {
  classifyModernWindowTone,
  emitDistantWindows,
  getWindowToneBuffer,
  type WindowToneBufferMap,
} from './worldWindowLod';
import { emitWorldGlass } from './worldWindows';
import { stampWorldArchBlocks } from './worldArchBlocks';
import {
  createTerrainMeshBuffers,
  type GreedyMeshBuffers,
  type TerrainMeshBuffers,
} from './worldBuffer';
import { buildChunkVoxelVolume, type ChunkVoxelVolume } from './worldChunkVolume';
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
import {
  bakeSkyExposureField,
  faceSkyExposureSampler,
  lazySeamRing,
  type SkyExposureSeamRing,
} from './worldSkyExposure';
import { stampWorldTreeBlocks } from './worldTreeBlocks';
import { stampUrbanCurbProfile, stampVolumeTerrainDetails } from './worldVolDetail';
import { stageCoarseFeatures } from './worldCoarseFeatures';
import { propagateVolumeSkyLight } from './worldVolPyramid';
import { emitWaterSurfaceFromArrays } from './worldWater';

export interface VoxelRegionMesh {
  /** Single 2D-greedy-meshed opaque pure-voxel mesh (`1` draw call): terrain, caves, bridges, walls, buildings, tree trunks & branches. */
  readonly terrain: TerrainMeshBuffers;
  readonly windows: TerrainMeshBuffers;
  readonly windowTones?: Readonly<WindowToneBufferMap>;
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
  windowTones: WindowToneBufferMap,
): LeafBlockMeshBuffer | null => {
  const staged = stageCoarseFeatures(product, scratch, originX, originZ, n, stepM, downsample);
  const { volume } = staged;
  if (staged.kind === 'chunk') attenuateSkyLightUnderLeaves(volume, staged.leaves);
  const field = bakeSkyExposureField(volume, product);
  emitBitboardGreedyMesh(volume, product, terrain, 8, false, field);
  if (staged.kind === 'horizon') return null;
  emitDistantWindows(product, volume, windows, windowTones);
  return emitLeafBlockMesh(volume, staged.leaves, product.source.terrain.seed);
};

const makeTrimGlassResolver =
  (windows: TerrainMeshBuffers, windowTones: WindowToneBufferMap) =>
  (
    low: readonly [number, number, number],
    high: readonly [number, number, number],
    modernUrban: boolean,
  ): TerrainMeshBuffers =>
    modernUrban
      ? getWindowToneBuffer(
          windowTones,
          classifyModernWindowTone(
            (low[0] + high[0]) * 0.5,
            (low[1] + high[1]) * 0.5,
            (low[2] + high[2]) * 0.5,
            true,
          ),
        )
      : windows;

/** Builds and stamps one LOD0 volume: terrain, details, architecture, curbs, and trees. */
const stampFineVolume = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  n: number,
  step: number,
  forcedRange?: { readonly minY: number; readonly maxY: number },
) => {
  const vol = buildChunkVoxelVolume(product, scratch, originX, originZ, n, step, 1, forcedRange, 1);
  stampVolumeTerrainDetails(vol, product, scratch);
  stampWorldArchBlocks(vol, product);
  stampUrbanCurbProfile(vol, scratch);
  const leafVol = stampWorldTreeBlocks(vol, product, scratch);
  return { vol, leafVol };
};

/** Seam ring width: two columns so the ring beyond the halo lies in the wider volume's core. */
const SEAM_RING_PAD = 2;

/**
 * Stamps the same LOD0 pipeline over the chunk widened by two columns on every side, so eave
 * lookups beyond the halo read the neighbor's real roofs and occupancy at the chunk's Y range.
 */
const buildSeamRing = (
  product: WorldProduct,
  chunk: ChunkVoxelVolume,
  n: number,
): SkyExposureSeamRing => {
  const step = chunk.stepM;
  const wide = n + SEAM_RING_PAD * 2;
  const [originX, originZ] = [
    chunk.originX - step * SEAM_RING_PAD,
    chunk.originZ - step * SEAM_RING_PAD,
  ];
  const scratch = ensureChunkColumnScratch(null, (wide + 2) * (wide + 2));
  fillChunkColumnScratch(product, originX, originZ, step, wide, scratch);
  const range = { minY: chunk.minY, maxY: chunk.minY + chunk.height * chunk.stepY };
  const { vol } = stampFineVolume(product, scratch, originX, originZ, wide, step, range);
  return { vol, field: bakeSkyExposureField(vol, product), offset: SEAM_RING_PAD };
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
  windowTones: WindowToneBufferMap,
): {
  readonly overhangColliders: readonly OverhangColliderBox[];
  readonly trimCount: number;
  readonly leaves: LeafBlockMeshBuffer | null;
} => {
  const { vol, leafVol } = stampFineVolume(product, scratch, originX, originZ, n, actualStep);
  propagateVolumeSkyLight(vol, product);
  attenuateSkyLightUnderLeaves(vol, leafVol);
  const ring = lazySeamRing(() => buildSeamRing(product, vol, n));
  const skyExposure = bakeSkyExposureField(vol, product, ring);
  const exposure = faceSkyExposureSampler(vol, skyExposure);
  emitBitboardGreedyMesh(vol, product, terrain, 8, true, skyExposure);
  emitChunkSubVoxels(
    emitWorldGlass(vol, terrain, windows, windowTones, exposure),
    product,
    terrain,
    skyExposure,
  );
  const trimCount = emitChunkArchTrims(
    product,
    terrain,
    windows,
    {
      minX: originX,
      maxX: originX + n * actualStep,
      minZ: originZ,
      maxZ: originZ + n * actualStep,
    },
    makeTrimGlassResolver(windows, windowTones),
    exposure,
  );
  return {
    overhangColliders: vol.overhangColliders,
    trimCount,
    leaves: emitLeafBlockMesh(vol, leafVol, product.source.terrain.seed),
  };
};

const emitRegionVolume = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  n: number,
  actualStep: number,
  downsample: RegionDownsample | undefined,
  terrain: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
  windowTones: WindowToneBufferMap,
) =>
  downsample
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
          windowTones,
        ),
        overhangColliders: [] as readonly OverhangColliderBox[],
        trimCount: 0,
      }
    : emitFineVolumeMesh(
        product,
        scratch,
        originX,
        originZ,
        n,
        actualStep,
        terrain,
        windows,
        windowTones,
      );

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
  const windowTones: WindowToneBufferMap = {};
  const fineOrCoarse = emitRegionVolume(
    product,
    scratch,
    originX,
    originZ,
    n,
    actualStep,
    downsample,
    terrain,
    windows,
    windowTones,
  );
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
  const hasTones = Object.values(windowTones).some((b) => b && b.indices.length > 0);
  return { terrain, windows, ...(hasTones ? { windowTones } : {}), ...fineOrCoarse, water, flora };
};
