import type { WorldProduct } from '../../../../compiler/world/contract';
import { type AshfoxSettingsOverride } from '../../../../settings';
import { chunkLodBlockSizes, chunkLodSteps } from './worldBorder';
import { worldLodDistances, worldLodErrors } from './worldLodRing';
import { preparedRegion } from './worldRegionCache';
import { skirtNeighbours } from './worldSkirts';
import { buildVoxelRegionMesh, finePipeline, coarsePipeline } from './worldMesh';
import type { ChunkTerrainSeal } from './worldSeal';

export const buildChunkLods = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  settings: AshfoxSettingsOverride | undefined,
  lightBake: boolean,
) => {
  const hf = product.heightfield;
  const [blocks, steps] = [chunkLodBlockSizes(hf), chunkLodSteps(hf)];
  const downsample = (k: 1 | 2) => ({
    mode: 'ceilMax' as const,
    layerM: blocks[k],
    baseStepM: blocks[0],
  });
  const cells = (k: number) => Math.round(hf.chunkSize / steps[k]!);
  const pipelines = [
    finePipeline(product, cells(0), steps[0]!),
    coarsePipeline(product, cells(1), steps[1]!, downsample(1)),
    coarsePipeline(product, cells(2), steps[2]!, downsample(2)),
  ];
  const neighbours = skirtNeighbours(product, originX, originZ, (x, z) =>
    pipelines.map((pipeline) => preparedRegion(product, pipeline, x, z).vol),
  );
  const lod0 = buildVoxelRegionMesh(product, originX, originZ, hf.chunkSize, steps[0], {
    settings,
    lightBake,
    skirtNeighbours: neighbours,
  });
  const coarse = (k: 1 | 2) =>
    buildVoxelRegionMesh(product, originX, originZ, hf.chunkSize, steps[k], {
      downsample: downsample(k),
      settings,
      lightBake,
      skyExposureSampler: lod0.skyExposureSampler,
      skirtNeighbours: neighbours,
    });
  return {
    lod0,
    lod1: coarse(1),
    lod2: coarse(2),
    errors: worldLodErrors(hf),
    distances: worldLodDistances(hf),
  };
};

export const chunkTerrainSeal = (lods: ReturnType<typeof buildChunkLods>): ChunkTerrainSeal => {
  const [fine, mid, coarse] = [lods.lod0.seal, lods.lod1.seal, lods.lod2.seal];
  if (!fine || !mid || !coarse) throw new Error('Missing emitted chunk terrain seal evidence');
  return [fine, mid, coarse];
};
