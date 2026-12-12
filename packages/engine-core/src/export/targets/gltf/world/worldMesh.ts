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
import { type ChunkVoxelVolume } from './worldChunkVolume';
import { buildChunkVoxelVolume } from './worldVolumeStamp';
import type { OverhangColliderBox } from './worldColliders';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  type ChunkColumnScratch,
} from './worldColumns';
import { buildChunkFloraMesh, type FloraMeshBuffer } from './worldFlora';
import { emitTerrainSkirts, type SkirtNeighbours } from './worldSkirts';
import { emitBitboardGreedyMesh, TERRAIN_AO_STEPS } from './worldGreedyMesh';
import { collectTerrainSeal, type ChunkTerrainSeal } from './worldSeal';
import {
  attenuateSkyLightUnderLeaves,
  emitLeafBlockMesh,
  type LeafBlockMeshBuffer,
} from './worldLeafBlocks';
import { bakeLightField, sampleQuadLightBake, type LightBakeField } from './worldLightBake';
import { blockLightReaches, blockOwnerRadius } from './worldBlockLight';
import { fillDownsampledColumnScratch, type RegionDownsample } from './worldPyramid';
import { emitChunkSubVoxels } from './worldSubVoxel';
import {
  bakeSkyExposureField,
  faceSkyExposureSampler,
  lazySeamRing,
  pointSkyExposureSampler,
  type PointExposureSampler,
  type SkyExposureSeamRing,
} from './worldSkyExposure';
import { stampWorldTrees } from './worldTreeStamp';
import { stampUrbanCurbProfile, stampVolumeTerrainDetails } from './worldVolDetail';
import {
  resolveCoarseFeatureSampling,
  stageCoarseFeatures,
  type CoarseFeatureSampling,
} from './worldCoarseFeatures';
import { propagateVolumeSkyLight } from './worldVolPyramid';
import {
  preparedRegion,
  regionNeighbourhood,
  type PreparedRegion,
  type RegionPipeline,
} from './worldRegionCache';
import { emitWaterSurfaceFromArrays } from './worldWater';

export interface VoxelRegionMesh {
  /** Single 2D-greedy-meshed opaque pure-voxel mesh (`1` draw call): terrain, caves, bridges, walls, buildings, tree trunks & branches. */
  readonly terrain: TerrainMeshBuffers;
  readonly windows: TerrainMeshBuffers;
  readonly windowTones?: Readonly<WindowToneBufferMap>;
  readonly trimCount: number;
  readonly seal: ChunkTerrainSeal[number] | null;
  readonly water: GreedyMeshBuffers | null;
  readonly flora: FloraMeshBuffer | null;
  readonly leaves: LeafBlockMeshBuffer | null;
  readonly overhangColliders: readonly OverhangColliderBox[];
  readonly skyExposureSampler?: PointExposureSampler;
}

interface VoxelRegionOptions {
  readonly downsample?: RegionDownsample;
  readonly settings?: AshfoxSettingsOverride;
  readonly lightBake?: boolean;
  readonly skirtNeighbours?: SkirtNeighbours;
  readonly skyExposureSampler?: PointExposureSampler;
}

/** Coarse LOD pipeline: column samples, staged coarse features, canopy-attenuated sky light. */
export const coarsePipeline = (
  product: WorldProduct,
  n: number,
  stepM: number,
  downsample: RegionDownsample,
  sampling: CoarseFeatureSampling = resolveCoarseFeatureSampling(downsample, stepM, n),
): RegionPipeline => ({
  key: `coarse:${n}:${stepM}:${downsample.mode}:${downsample.layerM}:${downsample.baseStepM}`,
  spanM: n * stepM,
  lightRadius: blockOwnerRadius(n, stepM),
  prepare: (originX, originZ) => {
    const scratch = ensureChunkColumnScratch(null, (n + 2) * (n + 2));
    fillDownsampledColumnScratch(product, originX, originZ, stepM, n, downsample, scratch);
    const staged = stageCoarseFeatures(
      product,
      scratch,
      originX,
      originZ,
      n,
      stepM,
      downsample,
      sampling,
    );
    if (staged.kind === 'horizon') return { vol: staged.volume, leaves: null, scratch };
    attenuateSkyLightUnderLeaves(staged.volume, staged.leaves);
    return { vol: staged.volume, leaves: staged.leaves, scratch };
  },
});

/** LOD0 pipeline: the chunk stamps (`stampFineVolume`), propagated sky light, canopy shade. */
export const finePipeline = (product: WorldProduct, n: number, step: number): RegionPipeline => ({
  key: `fine:${n}:${step}`,
  spanM: n * step,
  lightRadius: blockOwnerRadius(n, step),
  prepare: (originX, originZ) => {
    const scratch = ensureChunkColumnScratch(null, (n + 2) * (n + 2));
    fillChunkColumnScratch(product, originX, originZ, step, n, scratch);
    const { vol, leafVol } = stampFineVolume(product, scratch, originX, originZ, n, step);
    propagateVolumeSkyLight(vol, product);
    attenuateSkyLightUnderLeaves(vol, leafVol);
    return { vol, leaves: leafVol, scratch };
  },
});

/** Collider boxes of the same prepared fine volume consumed by the LOD0 mesher. */
export const collectChunkOverhangColliders = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  stepM: number,
): readonly OverhangColliderBox[] => {
  const n = Math.max(1, Math.round(product.heightfield.chunkSize / stepM));
  return preparedRegion(
    product,
    finePipeline(product, n, product.heightfield.chunkSize / n),
    originX,
    originZ,
  ).vol.overhangColliders;
};

/**
 * Light field of the region `pipeline` prepared at `(originX, originZ)`, read from the prepared
 * regions around it, and routes every later terrain quad's `_LIGHT_BAKE` through it.
 */
const attachLightBake = (
  product: WorldProduct,
  pipeline: RegionPipeline,
  region: PreparedRegion,
  terrain: TerrainMeshBuffers,
): LightBakeField => {
  const { vol } = region;
  const seeded = blockLightReaches(product, vol.originX, vol.originZ, vol.n, vol.stepM);
  const owners = regionNeighbourhood(product, pipeline, vol, seeded);
  const light = bakeLightField(owners, product, seeded);
  terrain.lightSampler = (corners, normal, out) => sampleQuadLightBake(light, corners, normal, out);
  return light;
};

const finishTerrainMesh = (
  product: WorldProduct,
  region: PreparedRegion,
  terrain: TerrainMeshBuffers,
  includeDown: boolean,
  opts: VoxelRegionOptions,
): VoxelRegionMesh['seal'] =>
  opts.skirtNeighbours
    ? collectTerrainSeal(region.vol, terrain, includeDown, product, region.scratch)
    : null;

const emitLodVolumeMesh = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  n: number,
  stepM: number,
  downsample: RegionDownsample,
  terrain: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
  windowTones: WindowToneBufferMap,
  options: VoxelRegionOptions,
): {
  readonly scratch: ChunkColumnScratch;
  readonly leaves: LeafBlockMeshBuffer | null;
  readonly seal: VoxelRegionMesh['seal'];
} => {
  const sampling = resolveCoarseFeatureSampling(downsample, stepM, n);
  const pipeline = coarsePipeline(product, n, stepM, downsample, sampling);
  // Horizon regions bake no light, so no neighbour ever reads them.
  const region =
    sampling.kind === 'horizon'
      ? pipeline.prepare(originX, originZ)
      : preparedRegion(product, pipeline, originX, originZ);
  const { vol, leaves, scratch } = region;
  const field = bakeSkyExposureField(vol, product);
  if (!leaves) {
    emitBitboardGreedyMesh(vol, product, terrain, TERRAIN_AO_STEPS, false, field);
    return { scratch, leaves: null, seal: null };
  }
  const light =
    options.lightBake === false ? undefined : attachLightBake(product, pipeline, region, terrain);
  emitBitboardGreedyMesh(vol, product, terrain, TERRAIN_AO_STEPS, false, field, light);
  if (options.skirtNeighbours)
    emitTerrainSkirts(vol, product, terrain, options.skirtNeighbours, field, light);
  const seal = finishTerrainMesh(product, region, terrain, product.caves.length > 0, options);
  emitDistantWindows(product, vol, windows, windowTones);
  return {
    scratch,
    seal,
    leaves: emitLeafBlockMesh(vol, leaves, product.source.terrain.seed, light),
  };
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
  const leafVol = stampWorldTrees(vol, product, scratch);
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
  const range = {
    minY: chunk.minY,
    maxY: chunk.minY + chunk.height * chunk.stepY,
  };
  const { vol } = stampFineVolume(product, scratch, originX, originZ, wide, step, range);
  return {
    vol,
    field: bakeSkyExposureField(vol, product),
    offset: SEAM_RING_PAD,
  };
};

const emitFineTerrainDetails = (
  product: WorldProduct,
  vol: ChunkVoxelVolume,
  terrain: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
  windowTones: WindowToneBufferMap,
  skyExposure: ReturnType<typeof bakeSkyExposureField>,
): number => {
  const exposure = faceSkyExposureSampler(vol, skyExposure);
  emitChunkSubVoxels(
    emitWorldGlass(vol, terrain, windows, windowTones, exposure),
    product,
    terrain,
    skyExposure,
  );
  const span = vol.n * vol.stepM;
  return emitChunkArchTrims(
    product,
    terrain,
    windows,
    {
      minX: vol.originX,
      maxX: vol.originX + span,
      minZ: vol.originZ,
      maxZ: vol.originZ + span,
    },
    makeTrimGlassResolver(windows, windowTones),
    exposure,
  );
};

const emitFineVolumeMesh = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  n: number,
  actualStep: number,
  terrain: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
  windowTones: WindowToneBufferMap,
  options: VoxelRegionOptions,
): {
  readonly scratch: ChunkColumnScratch;
  readonly seal: VoxelRegionMesh['seal'];
  readonly overhangColliders: readonly OverhangColliderBox[];
  readonly trimCount: number;
  readonly leaves: LeafBlockMeshBuffer | null;
  readonly skyExposureSampler: PointExposureSampler;
} => {
  const pipeline = finePipeline(product, n, actualStep);
  const region = preparedRegion(product, pipeline, originX, originZ);
  const { vol, scratch } = region;
  const leafVol = region.leaves!;
  const ring = lazySeamRing(() => buildSeamRing(product, vol, n));
  const skyExposure = bakeSkyExposureField(vol, product, ring);
  const light =
    options.lightBake === false ? undefined : attachLightBake(product, pipeline, region, terrain);
  emitBitboardGreedyMesh(vol, product, terrain, TERRAIN_AO_STEPS, true, skyExposure, light);
  if (options.skirtNeighbours)
    emitTerrainSkirts(vol, product, terrain, options.skirtNeighbours, skyExposure, light);
  const seal = finishTerrainMesh(product, region, terrain, true, options);
  const trimCount = emitFineTerrainDetails(
    product,
    vol,
    terrain,
    windows,
    windowTones,
    skyExposure,
  );
  return {
    scratch,
    seal,
    overhangColliders: vol.overhangColliders,
    trimCount,
    leaves: emitLeafBlockMesh(vol, leafVol, product.source.terrain.seed, light),
    skyExposureSampler: pointSkyExposureSampler(vol, skyExposure),
  };
};

const emitRegionVolume = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  n: number,
  actualStep: number,
  downsample: RegionDownsample | undefined,
  terrain: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
  windowTones: WindowToneBufferMap,
  options: VoxelRegionOptions,
) =>
  downsample
    ? {
        ...emitLodVolumeMesh(
          product,
          originX,
          originZ,
          n,
          actualStep,
          downsample,
          terrain,
          windows,
          windowTones,
          options,
        ),
        overhangColliders: [] as readonly OverhangColliderBox[],
        trimCount: 0,
      }
    : emitFineVolumeMesh(
        product,
        originX,
        originZ,
        n,
        actualStep,
        terrain,
        windows,
        windowTones,
        options,
      );

const emitRegionFlora = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  actualStep: number,
  n: number,
  downsample: RegionDownsample | undefined,
  options: VoxelRegionOptions,
): FloraMeshBuffer | null => {
  if (downsample) return null;
  const resolved = options.settings ? resolveSettings(options.settings) : DEFAULT_ASHFOX_SETTINGS;
  return buildChunkFloraMesh(
    product,
    scratch,
    originX,
    originZ,
    actualStep,
    n,
    resolved.world.floraDensity,
  );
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
  const terrain = createTerrainMeshBuffers();
  const windows = createTerrainMeshBuffers();
  const windowTones: WindowToneBufferMap = {};
  const { scratch, ...fineOrCoarse } = emitRegionVolume(
    product,
    originX,
    originZ,
    n,
    actualStep,
    downsample,
    terrain,
    windows,
    windowTones,
    options,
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
    options.skyExposureSampler ??
      ('skyExposureSampler' in fineOrCoarse ? fineOrCoarse.skyExposureSampler : undefined),
  );
  const flora = emitRegionFlora(
    product,
    scratch,
    originX,
    originZ,
    actualStep,
    n,
    downsample,
    options,
  );
  const hasTones = Object.values(windowTones).some((b) => b && b.indices.length > 0);
  return {
    terrain,
    windows,
    ...(hasTones ? { windowTones } : {}),
    ...fineOrCoarse,
    water,
    flora,
  };
};
