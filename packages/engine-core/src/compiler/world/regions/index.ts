/**
 * Public surface of regional terrain, water, and cross-boundary drainage (#3716).
 *
 * Owner: `compiler/world/regions`.
 * Guarantees:
 * - Half-open 64 m signed tiles with floor division for negatives; out-of-domain throws.
 * - Integer block X/Z, half-block Y ticks, single checked metric border.
 * - Bounded regular node grid (<= 257 nodes/axis, spacing S from 16 m doubled as needed).
 * - Bilinear lake and field-sampled sea contours across tiles, monotone stepped streams with
 *   1 tick/block finite bank erosion, and single-owner border crossings.
 * - Distance to water only within the requested shore band, with absence as its own value.
 * - A tile states the digest of what it was built from; no revision number or global digest.
 * - Pure deterministic outputs: zero global state, caches, PRNG, or wall-clock calls.
 */

export {
  MAX_NODE_DIM,
  REGION_TILE_METERS,
  STREAM_FLOW_THRESHOLD_M2,
  WATER_LAKE,
  WATER_NONE,
  WATER_OCEAN,
  WATER_STREAM,
  type CatchmentSummary,
  type LakeSummary,
  type NormalizedTerrain,
  type RegionEdgeExit,
  type RegionEdit,
  type RegionGround,
  type RegionLandform,
  type RegionRevision,
  type RegionTerrainSpec,
  type RegionTile,
  type SignedCell,
  type SignedTile,
  type TileRange,
  type WaterKind,
} from './types';
export { floorDiv, normalizeTerrain, tileOfBlock } from './coords';
export { buildCatchmentSummary, sampleBaseTicks } from './catchment';
export { region } from './region';
export { exteriorSampler, riversBeyond } from './exterior';
export { NO_WATER_IN_BAND } from './shore';
