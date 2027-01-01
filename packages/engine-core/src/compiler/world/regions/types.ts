/**
 * Ownership: regional terrain, water, and cross-boundary drainage contracts (#3716).
 * Guarantees: immutable records, integer block X/Z, half-block Y ticks, safe-integer keys,
 * finite bank halo, and bounded node summary (<= MAX_NODE_DIM per axis).
 */

import type { closedRing, segmentBounds } from '../../../math/terrainMask';

export const REGION_TILE_METERS = 64;
export const MAX_NODE_DIM = 257;
export { STREAM_FLOW_THRESHOLD_M2 } from '../../../math/channels';

export const WATER_NONE = 0;
export const WATER_STREAM = 1;
export const WATER_LAKE = 2;
export const WATER_OCEAN = 3;

export type WaterKind =
  typeof WATER_NONE | typeof WATER_STREAM | typeof WATER_LAKE | typeof WATER_OCEAN;

export interface TerrainWork {
  charge(steps: number, ticks?: number, bytes?: number, scratch?: number): void;
}

export interface SignedTile {
  readonly tx: number;
  readonly tz: number;
}
export interface SignedCell {
  readonly x: number;
  readonly z: number;
}
export interface TileRange {
  readonly minTx: number;
  readonly minTz: number;
  readonly maxTx: number;
  readonly maxTz: number;
}

/** Minimal geometric landform input; source: #3715. */
export interface RegionLandform {
  readonly kind: 'basin' | 'ridge';
  readonly xMeters: number;
  readonly zMeters: number;
  readonly radiusMeters: number;
  readonly deltaMeters: number;
  /** Of a basin, true when left out; false lets it drain to sea level. */
  readonly retainWater?: boolean;
}

// Serializable: tile workers receive the same resolved strategy as drainage.
export interface LandformProfile {
  readonly section: 'slope' | 'canyon' | 'spine' | 'scarp';
  readonly spacing: number;
  readonly incision: number;
  readonly coverTicks: number;
  readonly reposeTicks: number;
  readonly resistance: number;
  readonly erosion: number;
  readonly bounds: ReturnType<typeof segmentBounds>;
  readonly axis: readonly {
    x: number;
    z: number;
    radius: number;
    relief: number;
    falloff: number;
    along: number;
  }[];
}

export interface TerrainSource {
  readonly ring: ReturnType<typeof closedRing>;
  readonly dry: boolean;
  readonly preset: NormalizedTerrain;
  readonly x: number;
  readonly z: number;
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
  readonly weight: number;
  readonly transition: number;
  readonly climate?: readonly [number, number];
  readonly altitude?: readonly [number, number];
  readonly depth?: readonly [number, number];
  readonly profile: LandformProfile;
  readonly terrace: number;
  readonly phase: number;
}

export interface SourceGroup {
  band?: { minX: number; minZ: number; maxX: number; maxZ: number };
  readonly all: TerrainSource[];
  readonly surface: TerrainSource[];
  readonly dry: TerrainSource[];
}

export interface River {
  readonly name: string;
  readonly points: readonly (SignedCell & { level: number })[];
  readonly width: number;
  readonly depth: number;
  readonly outlet: 'sea' | 'lake' | 'river';
  readonly receiver?: string;
}
export interface TerrainSelection {
  /** `declared`: no automatic streams, and only the lakes that an author asked for. */
  readonly waterPolicy?: 'declared';
  readonly rivers?: readonly River[];
  readonly sources?: readonly TerrainSource[];
  readonly sourceIndex?: ReadonlyMap<number, ReadonlyMap<number, SourceGroup>>;
}

/** A box that a declared fill may hold: X and Z in columns, height in half-block ticks. */
export interface FillSpan {
  readonly low: readonly [number, number, number];
  readonly high: readonly [number, number, number];
}

/** Ledges on steep dry ground: rise over run, then three lengths in blocks. */
export interface Outcrop {
  readonly fills: readonly FillSpan[];
  readonly slope: number;
  /** Half of the span that the slope is measured over. */
  readonly reach: number;
  readonly mass: number;
  readonly relief: number;
}

export interface RegionTerrainSpec extends TerrainSelection {
  readonly outcrop?: {
    readonly slope: number;
    readonly spanMeters: number;
    readonly massMeters: number;
    readonly reliefMeters: number;
    readonly fills: readonly FillSpan[];
  };
  readonly riverWidths?: readonly number[];
  readonly id: string;
  readonly blockMeters: number;
  readonly widthMeters: number;
  readonly depthMeters: number;
  readonly seaLevelMeters: number;
  readonly baseElevationMeters: number;
  readonly reliefMeters: number;
  readonly maxBuildSlopeTicks: number;
  readonly landforms?: readonly RegionLandform[];
}

/** Integer-block terrain edit in a revision; source: #3715. */
export interface RegionEdit {
  readonly id: string;
  readonly x: number;
  readonly z: number;
  readonly radiusBlocks: number;
  readonly deltaTicks: number;
}

export interface RegionRevision {
  readonly number: number;
  readonly edits: readonly RegionEdit[];
}

export interface NormalizedTerrain extends TerrainSelection {
  readonly outcrop?: Outcrop;
  readonly riverWidths: readonly number[];
  readonly id: string;
  readonly blockMeters: number;
  readonly tileBlocks: number;
  readonly minTx: number;
  readonly minTz: number;
  readonly maxTx: number;
  readonly maxTz: number;
  readonly seaLevelTicks: number;
  readonly baseElevationTicks: number;
  readonly reliefTicks: number;
  readonly maxBuildSlopeTicks: number;
  readonly landforms: readonly {
    readonly kind: 'basin' | 'ridge';
    readonly x: number;
    readonly z: number;
    readonly radiusBlocks: number;
    readonly deltaTicks: number;
    readonly retainWater: boolean;
  }[];
}

export interface LakeSummary {
  readonly id: string;
  readonly outletCell: SignedCell;
  readonly outletTile: SignedTile;
  readonly levelTicks: number;
  readonly flowM2: number;
}

export type Station = readonly [x: number, z: number, levelTicks: number, widthBlocks: number];
export type Channel = {
  flow: number;
  mouth: number;
  stations: Station[];
  depth: number;
  axis?: number;
};

export interface Ocean {
  readonly level: number;
  readonly width: number;
  readonly depth: number;
  readonly tiles: ReadonlyMap<number, Uint32Array | boolean>;
}

/** Drainage grid (<= MAX_NODE_DIM nodes per axis) and connected sea tiles. */
export interface CatchmentSummary extends DrainageGrid {
  readonly channels: ReadonlyMap<number, readonly Channel[]>;
  readonly channelReach: number;
}
export interface DrainageGrid {
  readonly ocean: Ocean;
  readonly riverWidths: readonly number[];
  readonly blockMeters: number;

  readonly seed: number;
  readonly terrainId: string;
  readonly originX: number;
  readonly originZ: number;
  readonly stepBlocks: number;
  readonly tileBlocks: number;
  readonly nx: number;
  readonly nz: number;
  readonly rawTicks: Int32Array;
  readonly levelTicks: Int32Array;
  readonly parent: Int32Array;
  readonly mouths: Int32Array;
  readonly lakeRoot: Int32Array;
  readonly isSea: Uint8Array;
  readonly flowM2: Float64Array;
  readonly lakes: readonly LakeSummary[];
}

export interface RegionTile {
  readonly id: string;
  readonly seed: number;
  readonly terrainId: string;
  readonly revision: number;
  readonly tile: SignedTile;
  readonly tileBlocks: number;
  readonly minX: number;
  readonly minZ: number;
  readonly heights: Int32Array;
  readonly waterRoots: Int32Array;
  /** Downstream cardinal axis, ±1 for X and ±2 for Z. */
  readonly streamAxis: Int8Array;
  readonly waterKind: Uint8Array;
  readonly waterLevelTicks: Int32Array;
  /** Cardinal steps to water, 0 on water, NO_WATER_IN_BAND when none is within the shore band. */
  readonly waterDistance: Uint16Array;
  /** Largest height step to a cardinal neighbour, in ticks per block. */
  readonly slope: Uint16Array;
  /** Material inputs for the retained or newly exposed surface. */
  readonly skin?: {
    readonly slope: Uint16Array;
    readonly waterDistance: Uint16Array;
    readonly cut: Uint8Array;
  };
  /** 1 where the column is part of a steep outcrop; absent without one. */
  readonly outcrop?: Uint8Array;
  readonly buildable: Uint8Array;
  readonly flow: Float64Array;
}

/** What the columns of one tile are read from. */
export type RegionGround = Pick<
  RegionTile,
  | 'tile'
  | 'tileBlocks'
  | 'minX'
  | 'minZ'
  | 'heights'
  | 'waterKind'
  | 'waterRoots'
  | 'streamAxis'
  | 'waterLevelTicks'
  | 'waterDistance'
  | 'slope'
  | 'skin'
  | 'outcrop'
> & {
  /** Blocks from one column to the next; 1 when left out. */
  readonly stride?: number;
};
