/**
 * Prepared chunk regions, shared between a chunk's own mesh and its neighbours' light bakes.
 *
 * A region is stamped, sky lit and canopy attenuated once per LOD pipeline. The emitted chunk
 * meshes it, and the `_LIGHT_ST` field of every chunk around it reads the cells it owns
 * (`worldLightBake`), so no chunk restamps a neighbour's cells.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { ChunkVoxelVolume } from './worldChunkVolume';
import type { ChunkColumnScratch } from './worldColumns';
import type { RegionLeaves } from './worldLeafVolume';

/** A region stamped by its LOD pipeline, sky lit and attenuated under its canopy. */
export interface PreparedRegion {
  readonly vol: ChunkVoxelVolume;
  /** Column samples the region was stamped from; water and flora read them too. */
  readonly scratch: ChunkColumnScratch;
  /** Leaf volume and fine-to-coarse factor for non-horizon regions. */
  readonly leaves?: RegionLeaves;
}

/** One LOD's stamping pipeline; every region it prepares tiles the world at `spanM`. */
export interface RegionPipeline {
  /** Identity of the pipeline: step, cell count and sampling. */
  readonly key: string;
  readonly spanM: number;
  /** Maximum owner radius in chunks at this mesh lattice. */
  readonly lightRadius: number;
  readonly prepare: (originX: number, originZ: number) => PreparedRegion;
}

/** Owner volumes in a square centred on `vol`, with a row-major tile lattice. */
export interface OwnerNeighbourhood {
  readonly vol: ChunkVoxelVolume;
  readonly radius: number;
  readonly tiles: readonly (ChunkVoxelVolume | null)[];
}

export const tileSide = (radius: number): number => 2 * radius + 1;

/** Tile coordinate of chunk-core cell `g`, or `-1` outside the neighbourhood. */
export const tileOf = (g: number, n: number, radius: number): number => {
  const t = Math.floor(g / n) + radius;
  return t < 0 || t >= tileSide(radius) ? -1 : t;
};

const regions = new WeakMap<WorldProduct, Map<string, Map<string, PreparedRegion>>>();

/** Keep one full neighbourhood of rows per LOD while building in row-major order. */
const regionCapacity = (product: WorldProduct, pipeline: RegionPipeline): number => {
  const columns = product.heightfield.chunksPerAxis + 2;
  return Math.min(columns, tileSide(pipeline.lightRadius)) * columns;
};

/** The region of `pipeline` at `(originX, originZ)`, prepared once and kept least recently used. */
export const preparedRegion = (
  product: WorldProduct,
  pipeline: RegionPipeline,
  originX: number,
  originZ: number,
): PreparedRegion => {
  let byPipeline = regions.get(product);
  if (!byPipeline) {
    byPipeline = new Map();
    regions.set(product, byPipeline);
  }
  let byKey = byPipeline.get(pipeline.key);
  if (!byKey) {
    byKey = new Map();
    byPipeline.set(pipeline.key, byKey);
  }
  const key = `${originX},${originZ}`;
  const hit = byKey.get(key);
  if (hit) {
    byKey.delete(key);
    byKey.set(key, hit);
    return hit;
  }
  const region = pipeline.prepare(originX, originZ);
  byKey.set(key, region);
  const capacity = regionCapacity(product, pipeline);
  for (const oldest of byKey.keys()) {
    if (byKey.size <= capacity) break;
    byKey.delete(oldest);
  }
  return region;
};

/**
 * Volumes covering `radius` owner chunks around `vol`; owners wholly outside the world are
 * null. Two cells past the core suffice for unseeded corner samples; seeded chunks read the
 * full block-light reach.
 */
export const regionNeighbourhood = (
  product: WorldProduct,
  pipeline: RegionPipeline,
  vol: ChunkVoxelVolume,
  seeded: boolean,
): OwnerNeighbourhood => {
  const radius = seeded ? pipeline.lightRadius : Math.ceil(2 / vol.n);
  const half = product.heightfield.size * 0.5;
  const span = pipeline.spanM;
  const inside = (o: number): boolean => o + span > -half && o < half;
  const tiles: (ChunkVoxelVolume | null)[] = [];
  for (let dz = -radius; dz <= radius; dz += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      const [ox, oz] = [vol.originX + dx * span, vol.originZ + dz * span];
      tiles.push(
        dx === 0 && dz === 0
          ? vol
          : inside(ox) && inside(oz)
            ? preparedRegion(product, pipeline, ox, oz).vol
            : null,
      );
    }
  }
  return { vol, radius, tiles };
};
