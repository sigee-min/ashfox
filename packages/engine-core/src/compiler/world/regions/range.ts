/**
 * Ownership: single-rule tile invalidation and cancellable range iteration (#3716).
 * Guarantees: a tile is dirty iff its footprint digest changed; range iteration computes
 * the bounded node summary once, holds no tile list, yields one tile at a time in fixed
 * (tz, tx) order, and checks AbortSignal between tiles.
 */

import { buildCatchmentSummary } from './catchment';
import { assertTileInDomain, normalizeTerrain, sortEdits } from './coords';
import { BANK_WIDTH_BLOCKS, footprintFor, region } from './region';
import type {
  RegionRangeOptions,
  RegionRangeStats,
  RegionRevision,
  RegionTerrainSpec,
  RegionTile,
  SignedTile,
  TileRange,
} from './types';

/** Marks a tile dirty iff its dependency footprint digest changed. */
export const invalidateRegionDependents = (
  seed: number,
  terrainSpec: RegionTerrainSpec,
  prevRevision: RegionRevision,
  nextRevision: RegionRevision,
  shoreBandBlocks = 0,
): { readonly dirty: readonly SignedTile[] } => {
  const terrain = normalizeTerrain(terrainSpec);
  const prevEdits = sortEdits(prevRevision.edits);
  const nextEdits = sortEdits(nextRevision.edits);
  const prevSum = buildCatchmentSummary(seed, terrain, prevEdits);
  const nextSum = buildCatchmentSummary(seed, terrain, nextEdits);
  const dirty: SignedTile[] = [];
  for (let tz = terrain.minTz; tz < terrain.maxTz; tz += 1) {
    for (let tx = terrain.minTx; tx < terrain.maxTx; tx += 1) {
      const tile = { tx, tz };
      if (
        footprintFor(seed, terrain, tile, prevSum, prevEdits, shoreBandBlocks).digest !==
        footprintFor(seed, terrain, tile, nextSum, nextEdits, shoreBandBlocks).digest
      ) {
        dirty.push(Object.freeze(tile));
      }
    }
  }
  return Object.freeze({ dirty: Object.freeze(dirty) });
};

/**
 * Yields tiles in a half-open TileRange one at a time in fixed (tz, tx) order.
 * Holds no resident tile list; returns only statistics not computable from inputs.
 */
export function* iterateRegionRange(
  seed: number,
  terrainSpec: RegionTerrainSpec,
  range: TileRange,
  revision: RegionRevision,
  options: RegionRangeOptions = {},
): Generator<RegionTile, RegionRangeStats, void> {
  if (
    ![range.minTx, range.minTz, range.maxTx, range.maxTz].every(Number.isInteger) ||
    range.maxTx < range.minTx ||
    range.maxTz < range.minTz
  ) {
    throw new RangeError('invalid TileRange');
  }
  const terrain = normalizeTerrain(terrainSpec);
  if (range.maxTx > range.minTx && range.maxTz > range.minTz) {
    assertTileInDomain({ tx: range.minTx, tz: range.minTz }, terrain);
    assertTileInDomain({ tx: range.maxTx - 1, tz: range.maxTz - 1 }, terrain);
  }
  const summary =
    options.catchment ?? buildCatchmentSummary(seed, terrain, sortEdits(revision.edits));
  const tileBlocks = terrain.tileBlocks;
  const band = options.shoreBandBlocks ?? 0;
  const pad = Math.max(BANK_WIDTH_BLOCKS + 1, band);
  for (let tz = range.minTz; tz < range.maxTz; tz += 1) {
    for (let tx = range.minTx; tx < range.maxTx; tx += 1) {
      if (options.signal?.aborted) {
        const reason: unknown = options.signal.reason;
        throw reason instanceof Error
          ? reason
          : new Error(typeof reason === 'string' ? reason : 'aborted');
      }
      yield region(seed, terrainSpec, { tx, tz }, revision, summary, band);
    }
  }
  const stats = Object.freeze({
    haloCells: (tileBlocks + pad * 2) ** 2 - tileBlocks * tileBlocks,
    nodeCount: summary.nx * summary.nz,
  });
  options.onStats?.(stats);
  return stats;
}
