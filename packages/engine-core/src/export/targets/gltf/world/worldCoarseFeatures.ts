import type { WorldProduct } from '../../../../compiler/world/contract';
import { stampHorizonVolumeSkylines, stampWorldArchBlocks } from './worldArchBlocks';
import { type ChunkVoxelVolume } from './worldChunkVolume';
import { buildChunkVoxelVolume } from './worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  type ChunkColumnScratch,
} from './worldColumns';
import { attenuateSkyLightUnderLeaves } from './worldLeafBlocks';
import type { RegionDownsample } from './worldPyramid';
import { stampHorizonTreeSilhouettes, stampWorldTrees } from './worldTreeStamp';
import { downsampleChunkVolume, propagateVolumeSkyLight } from './worldVolPyramid';

export type CoarseFeatureSampling =
  | { readonly kind: 'horizon' }
  | { readonly kind: 'direct' }
  | { readonly kind: 'fine'; readonly factor: number };

type StagedCoarseFeatures =
  | { readonly kind: 'horizon'; readonly volume: ChunkVoxelVolume }
  | { readonly kind: 'chunk'; readonly volume: ChunkVoxelVolume };

/** How a coarse region samples its features; a light window reuses its chunk's choice. */
export const resolveCoarseFeatureSampling = (
  downsample: RegionDownsample,
  stepM: number,
  n: number,
): CoarseFeatureSampling => {
  if (downsample.mode === 'min') return { kind: 'horizon' };
  const factor = Math.max(1, Math.round(stepM / downsample.baseStepM));
  const exactFactor = Math.abs(stepM - factor * downsample.baseStepM) < 1e-6;
  // Keep the temporary fine volume bounded while preserving voxel detail at exact ratios.
  if (exactFactor && factor > 1 && factor <= 4 && n * factor <= 64) {
    return { kind: 'fine', factor };
  }
  return { kind: 'direct' };
};

/**
 * Samples the canonical features with `sampling` (`resolveCoarseFeatureSampling` of the emitted
 * chunk) before either path emits geometry.
 */
export const stageCoarseFeatures = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  n: number,
  stepM: number,
  downsample: RegionDownsample,
  sampling: CoarseFeatureSampling,
): StagedCoarseFeatures => {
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
  // Fine pooling needs provenance for architecture that uses terrain atlas layers.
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
    return { kind: 'chunk', volume };
  }
  propagateVolumeSkyLight(sampled, product);
  attenuateSkyLightUnderLeaves(sampled, leaves, 1);
  return { kind: 'chunk', volume: sampled };
};
