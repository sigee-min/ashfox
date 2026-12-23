/**
 * World frontage solver types and rank/scale rules.
 * Owner: compiler/world/frontage (#3717).
 * Guarantees: immutable plain records, integer block X/Z, half-block Y ticks,
 * fixed rank widths without residual widening, level lot pads, no redundant fields.
 */
export type ZoneScale = 'small' | 'medium' | 'large'; // source: #3715
export type PathRank = 'access' | 'local' | 'central'; // source: #3715
export type QuarterTurn = 0 | 1 | 2 | 3;
export interface Cardinal {
  readonly dx: -1 | 0 | 1;
  readonly dz: -1 | 0 | 1;
}
export interface Cell2 {
  readonly x: number;
  readonly z: number;
}
export interface WalkCell extends Cell2 {
  readonly y: number;
}
export interface RegionTile {
  readonly tx: number;
  readonly tz: number;
}
export type SurfaceKind =
  'street' | 'bridge' | 'plaza' | 'junction' | 'crossing' | 'shoulder' | 'approach';
export interface Bounds2 {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}
/** Usable ground mask, water mask (0 = land, non-zero = water), and half-block ticks (#3716). */
export interface UsableGrid {
  readonly minX: number;
  readonly minZ: number;
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly usable: Uint8Array;
  readonly water: Uint8Array;
  readonly heightTicks: Int32Array;
}
/** Zone scale and per-lot footprint coverage in (0, 1] (source: #3715). */
export interface ZoneSpec {
  readonly id: string;
  readonly scale: ZoneScale;
  readonly density: number;
}
/** Grammar-like plaza input; center is omitted when the solver places it (source: #3715). */
export interface PlazaInput {
  readonly id: string;
  readonly size: readonly [number, number];
  readonly center?: Cell2;
  readonly links?: readonly string[];
}
/** Grammar-like path input; ends and links name path or plaza IDs (source: #3715). */
export interface PathInput {
  readonly id: string;
  readonly rank: PathRank;
  readonly from?: string;
  readonly to?: string;
  readonly links?: readonly string[];
}
/** Footprint envelope before rotation (source: #3718). */
export interface FootprintEnvelope {
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly entryNormal: Cardinal;
  readonly entryWidth?: number;
  readonly approachDepth: number;
  readonly entryOffset?: number;
}
/** Exact-count lot request; front names a path or plaza, or omits for all (#3715, #3718). */
export interface LotRequest {
  readonly sourceId: string;
  readonly front?: string;
  readonly count: number;
  readonly footprint: FootprintEnvelope;
  /** Entry cells no lot of this request may use: a door there cannot be reached (#3719). */
  readonly barred?: readonly Cell2[];
}
export interface FrontageInput {
  readonly seed: number;
  readonly tileBlocks: number;
  readonly maxCutFill?: number;
  readonly zone: ZoneSpec;
  readonly grid: UsableGrid;
  readonly paths: readonly PathInput[];
  readonly plazas?: readonly PlazaInput[];
  readonly placements?: readonly LotRequest[];
  readonly fixtureSpacing?: number;
}
export interface PublicCell extends WalkCell {
  readonly id: string;
  readonly surface: Exclude<SurfaceKind, 'shoulder' | 'approach'>;
  readonly rank?: PathRank;
  readonly routeIds: readonly string[];
  readonly networkDistance: number;
}
export interface ShoulderCell extends WalkCell {
  readonly id: string;
  readonly routeId: string;
}
export interface FixturePlacement extends WalkCell {
  readonly id: string;
  readonly pathId: string;
  readonly networkDistance: number;
}
export interface PublicEdge {
  readonly id: string;
  readonly pathId: string;
  readonly rank: PathRank;
  readonly width: number;
  readonly centerline: readonly WalkCell[];
  readonly crossings: readonly Cell2[];
  readonly fixtures: readonly FixturePlacement[];
}
export interface LotBoundary {
  readonly id: string;
  readonly sourceId: string;
  readonly frontageId: string;
  readonly frontPathId: string;
  readonly rotation: QuarterTurn;
  readonly entryNormal: Cardinal;
  readonly entryCell: WalkCell;
  readonly padTick: number;
  readonly bounds: Bounds2;
  readonly footprintBounds: Bounds2;
  readonly approachCells: readonly WalkCell[];
}
export type FrontageErrorCode =
  | 'invalid_input'
  | 'rank_scale'
  | 'central_hub'
  | 'slope'
  | 'disconnected'
  | 'no_frontage'
  | 'unsatisfied_lot';
export interface FailIds {
  readonly lotId?: string;
  readonly requestId?: string;
  readonly pathId?: string;
}
export interface FrontageError extends FailIds {
  readonly code: FrontageErrorCode;
  readonly constraint: string;
  readonly required?: number;
  readonly available?: number;
}
export type FrontageResult =
  | {
      readonly ok: true;
      readonly publicCells: readonly PublicCell[];
      readonly shoulders: readonly ShoulderCell[];
      readonly edges: readonly PublicEdge[];
      readonly lots: readonly LotBoundary[];
      readonly rootCell: WalkCell;
    }
  | { readonly ok: false; readonly error: FrontageError };
