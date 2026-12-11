/**
 * Prepared chunk regions, shared between a chunk's own mesh and its neighbours' light bakes.
 *
 * A region is stamped, sky lit and canopy attenuated once per LOD pipeline. The emitted chunk
 * meshes it, and the `_LIGHT_BAKE` field of every chunk around it reads the cells it owns
 * (`worldLightBake`), so no chunk restamps a neighbour's cells.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { ChunkVoxelVolume } from './worldChunkVolume';
import type { ChunkColumnScratch } from './worldColumns';
import type { ChunkLeafVolume } from './worldTreeStamp';

/** A region stamped by its LOD pipeline, sky lit and attenuated under its canopy. */
export interface PreparedRegion {
  readonly vol: ChunkVoxelVolume;
  readonly leaves: ChunkLeafVolume | null;
  /** Column samples the region was stamped from; water and flora read them too. */
  readonly scratch: ChunkColumnScratch;
}

/** One LOD's stamping pipeline; every region it prepares tiles the world at `spanM`. */
export interface RegionPipeline {
  /** Identity of the pipeline: step, cell count and sampling. */
  readonly key: string;
  readonly spanM: number;
  readonly prepare: (originX: number, originZ: number) => PreparedRegion;
}

const regions = new WeakMap<WorldProduct, Map<string, PreparedRegion>>();

/**
 * Regions kept per product: three LODs times three rows of chunks, so a row-major build prepares
 * every region once while its neighbours still need it.
 */
const regionCapacity = (product: WorldProduct): number =>
  9 * (product.heightfield.chunksPerAxis + 2);

/** The region of `pipeline` at `(originX, originZ)`, prepared once and kept least recently used. */
export const preparedRegion = (
  product: WorldProduct,
  pipeline: RegionPipeline,
  originX: number,
  originZ: number,
): PreparedRegion => {
  let byKey = regions.get(product);
  if (!byKey) {
    byKey = new Map();
    regions.set(product, byKey);
  }
  const key = `${pipeline.key}@${originX},${originZ}`;
  const hit = byKey.get(key);
  if (hit) {
    byKey.delete(key);
    byKey.set(key, hit);
    return hit;
  }
  const region = pipeline.prepare(originX, originZ);
  byKey.set(key, region);
  const capacity = regionCapacity(product);
  for (const oldest of byKey.keys()) {
    if (byKey.size <= capacity) break;
    byKey.delete(oldest);
  }
  return region;
};

/**
 * Volumes of the 3x3 regions around `(originX, originZ)` (`(dz + 1) * 3 + dx + 1`); a neighbour
 * wholly outside the world is `null`.
 */
export const regionNeighbourhood = (
  product: WorldProduct,
  pipeline: RegionPipeline,
  originX: number,
  originZ: number,
): (ChunkVoxelVolume | null)[] => {
  const half = product.heightfield.size * 0.5;
  const span = pipeline.spanM;
  const inside = (o: number): boolean => o + span > -half && o < half;
  const tiles: (ChunkVoxelVolume | null)[] = [];
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const [ox, oz] = [originX + dx * span, originZ + dz * span];
      const own = dx === 0 && dz === 0;
      tiles.push(
        own || (inside(ox) && inside(oz)) ? preparedRegion(product, pipeline, ox, oz).vol : null,
      );
    }
  }
  return tiles;
};
