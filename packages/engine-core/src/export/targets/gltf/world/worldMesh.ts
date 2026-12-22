import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import { emitChunkArchTrims } from './worldArchTrims';
import {
  type WorldWindowTone,
  emitDistantOpenings,
  getWindowToneBuffer,
  type WindowToneBufferMap,
} from './worldWindowLod';
import { emitWorldGlass } from './worldWindows';
import { stampHorizonVolumeSkylines, stampWorldArchBlocks } from './worldArchBlocks';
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
  emitWorldLeafBlocks,
  type LeafBlockMeshBuffer,
  type LeafNeighborRegion,
} from './worldLeafBlocks';
import { bakeLightField, sampleQuadLightBake, type LightBakeField } from './worldLightBake';
import type { VoxelGiBrick } from '../../../../../../library/sdk/spec/voxelGi';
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
import { stampHorizonTreeSilhouettes, stampWorldTrees } from './worldTreeStamp';
import type { RegionLeaves } from './worldLeafVolume';
import { stampUrbanCurbProfile, stampVolumeTerrainDetails } from './worldVolDetail';
import { downsampleChunkVolume, propagateVolumeSkyLight } from './worldVolPyramid';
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
  readonly skirts: ReturnType<typeof emitTerrainSkirts> | null;
  readonly seal: ChunkTerrainSeal[number] | null;
  readonly water: GreedyMeshBuffers | null;
  readonly flora: FloraMeshBuffer | null;
  readonly leaves: LeafBlockMeshBuffer | null;
  readonly overhangColliders: readonly OverhangColliderBox[];
  readonly skyExposureSampler?: PointExposureSampler;
  readonly giBricks?: readonly VoxelGiBrick[];
}

type CoarseFeatureSampling =
  | { readonly kind: 'horizon' }
  | { readonly kind: 'direct' }
  | { readonly kind: 'fine'; readonly factor: number };

const resolveCoarseFeatureSampling = (
  downsample: RegionDownsample,
  stepM: number,
  n: number,
): CoarseFeatureSampling => {
  if (downsample.mode === 'min') return { kind: 'horizon' };
  const factor = Math.max(1, Math.round(stepM / downsample.baseStepM));
  const exactFactor = Math.abs(stepM - factor * downsample.baseStepM) < 1e-6;
  return exactFactor && factor > 1 && factor <= 4 && n * factor <= 64
    ? { kind: 'fine', factor }
    : { kind: 'direct' };
};

const stageCoarseFeatures = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  n: number,
  stepM: number,
  downsample: RegionDownsample,
  sampling: CoarseFeatureSampling,
):
  | { readonly kind: 'horizon'; readonly volume: ChunkVoxelVolume }
  | {
      readonly kind: 'chunk';
      readonly volume: ChunkVoxelVolume;
      readonly leaves: RegionLeaves;
    } => {
  const factor = sampling.kind === 'fine' ? sampling.factor : 1;
  const sampleCount = n * factor;
  const sampleStep = sampling.kind === 'fine' ? downsample.baseStepM : stepM;
  const columns =
    sampling.kind === 'fine' ? ensureChunkColumnScratch(null, (sampleCount + 2) ** 2) : scratch;
  if (sampling.kind === 'fine') {
    fillChunkColumnScratch(product, originX, originZ, sampleStep, sampleCount, columns);
  }
  const sampledTerrain = buildChunkVoxelVolume(
    product,
    columns,
    originX,
    originZ,
    sampleCount,
    sampleStep,
    factor,
    undefined,
    sampling.kind === 'fine' ? sampleStep : downsample.layerM,
    sampling.kind === 'horizon',
  );
  const sampled =
    sampling.kind === 'fine'
      ? { ...sampledTerrain, sharedArchitectureVoxels: new Set<number>() }
      : sampledTerrain;
  if (sampling.kind === 'horizon') {
    stampHorizonVolumeSkylines(sampled, product);
    stampHorizonTreeSilhouettes(sampled, product);
    propagateVolumeSkyLight(sampled, product);
    return { kind: 'horizon', volume: sampled };
  }
  stampWorldArchBlocks(sampled, product, sampling.kind === 'direct');
  const leaves = stampWorldTrees(
    sampled,
    product,
    undefined,
    sampling.kind === 'fine' || sampleStep < 4,
  );
  if (sampling.kind === 'fine') {
    const volume = downsampleChunkVolume(sampled, scratch, product, factor, leaves);
    attenuateSkyLightUnderLeaves(volume, leaves, factor);
    return { kind: 'chunk', volume, leaves: { lv: leaves, factor } };
  }
  propagateVolumeSkyLight(sampled, product);
  attenuateSkyLightUnderLeaves(sampled, leaves, 1);
  return { kind: 'chunk', volume: sampled, leaves: { lv: leaves, factor: 1 } };
};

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
    return staged.kind === 'chunk'
      ? { vol: staged.volume, scratch, leaves: staged.leaves }
      : { vol: staged.volume, scratch };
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
    return { vol, scratch, leaves: { lv: leafVol, factor: 1 } };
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
 * regions around it, and routes every later terrain quad's `_LIGHT_ST` through it.
 */
const attachLightBake = (
  product: WorldProduct,
  pipeline: RegionPipeline,
  vol: ChunkVoxelVolume,
  leaves: RegionLeaves,
  terrain: TerrainMeshBuffers,
): LightBakeField => {
  const seeded = blockLightReaches(product, vol.originX, vol.originZ, vol.n, vol.stepM);
  const owners = regionNeighbourhood(product, pipeline, vol, seeded);
  const light = bakeLightField(owners, product, seeded, leaves);
  terrain.lightSampler = (corners, normal, out) => sampleQuadLightBake(light, corners, normal, out);
  return light;
};

const requireRegionLeaves = (region: PreparedRegion): RegionLeaves => {
  if (!region.leaves) throw new Error('Light bake: missing region leaf volume');
  return region.leaves;
};

const finishTerrainMesh = (
  product: WorldProduct,
  region: PreparedRegion,
  terrain: TerrainMeshBuffers,
  includeDown: boolean,
  { skirtNeighbours }: VoxelRegionOptions,
  field: ReturnType<typeof bakeSkyExposureField>,
  light: LightBakeField | undefined,
) => {
  if (!skirtNeighbours) return { seal: null, skirts: null };
  const skirts = emitTerrainSkirts(region.vol, product, terrain, skirtNeighbours, field, light);
  const seal = collectTerrainSeal(region.vol, terrain, includeDown, product, region.scratch);
  return { seal, skirts };
};

/** Reads the 8 adjacent chunks' prepared volumes and leaves for seam-exact canopy depth & halos (non-recursive). */
const neighbourRegions = (
  product: WorldProduct,
  pipeline: RegionPipeline,
  vol: ChunkVoxelVolume,
  leaves: RegionLeaves,
): readonly (LeafNeighborRegion | null)[] | undefined => {
  if (leaves.lv.count === 0) return undefined;
  const half = product.heightfield.size * 0.5;
  const span = pipeline.spanM;
  const inside = (o: number): boolean => o + span > -half && o < half;
  const out: (LeafNeighborRegion | null)[] = new Array(9).fill(null);
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dz === 0) continue;
      const [ox, oz] = [vol.originX + dx * span, vol.originZ + dz * span];
      if (!inside(ox) || !inside(oz)) continue;
      const region = preparedRegion(product, pipeline, ox, oz);
      if (region.leaves) out[(dz + 1) * 3 + dx + 1] = { vol: region.vol, lv: region.leaves.lv };
    }
  }
  return out;
};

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
) => {
  const sampling = resolveCoarseFeatureSampling(downsample, stepM, n);
  const pipeline = coarsePipeline(product, n, stepM, downsample, sampling);
  // Horizon regions bake no light, so no neighbour ever reads them.
  const region =
    sampling.kind === 'horizon'
      ? pipeline.prepare(originX, originZ)
      : preparedRegion(product, pipeline, originX, originZ);
  const { vol, scratch } = region;
  const field = bakeSkyExposureField(vol, product);
  if (sampling.kind === 'horizon') {
    emitBitboardGreedyMesh(vol, product, terrain, TERRAIN_AO_STEPS, false, field);
    return { scratch, leaves: null, seal: null, skirts: null };
  }
  const leaves = requireRegionLeaves(region);
  const light =
    options.lightBake === false
      ? undefined
      : attachLightBake(product, pipeline, vol, leaves, terrain);
  emitBitboardGreedyMesh(vol, product, terrain, TERRAIN_AO_STEPS, false, field, light);
  const boundary = finishTerrainMesh(
    product,
    region,
    terrain,
    product.caves.length > 0,
    options,
    field,
    light,
  );
  emitDistantOpenings(product, vol, terrain, windows, windowTones);
  return {
    scratch,
    ...boundary,
    leaves: emitWorldLeafBlocks(
      product,
      vol,
      leaves.lv,
      leaves.factor,
      light,
      neighbourRegions(product, pipeline, vol, leaves),
    ),
  };
};

const makeTrimGlassResolver =
  (windows: TerrainMeshBuffers, windowTones: WindowToneBufferMap) =>
  (tone?: WorldWindowTone): TerrainMeshBuffers =>
    tone === 'amber' ? windows : getWindowToneBuffer(windowTones, tone ?? 'unlit');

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
  stampUrbanCurbProfile(vol, scratch, product);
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
    windows,
    windowTones,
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
) => {
  const pipeline = finePipeline(product, n, actualStep);
  const region = preparedRegion(product, pipeline, originX, originZ);
  const { vol, scratch } = region;
  const ring = lazySeamRing(() => buildSeamRing(product, vol, n));
  const skyExposure = bakeSkyExposureField(vol, product, ring);
  const leaves = requireRegionLeaves(region);
  const light =
    options.lightBake === false
      ? undefined
      : attachLightBake(product, pipeline, vol, leaves, terrain);
  emitBitboardGreedyMesh(vol, product, terrain, TERRAIN_AO_STEPS, true, skyExposure, light);
  const boundary = finishTerrainMesh(product, region, terrain, true, options, skyExposure, light);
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
    ...boundary,
    overhangColliders: vol.overhangColliders,
    trimCount,
    leaves: emitWorldLeafBlocks(
      product,
      vol,
      leaves.lv,
      leaves.factor,
      light,
      neighbourRegions(product, pipeline, vol, leaves),
    ),
    skyExposureSampler: pointSkyExposureSampler(vol, skyExposure),
    ...(light ? { giBricks: light.giBricks } : {}),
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
    true,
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
