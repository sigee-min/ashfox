/**
 * World frontage solver types and rank/scale rules.
 * Owner: compiler/world/frontage (#3717).
 * Guarantees: immutable plain records, integer block X/Z, half-block Y ticks,
 * fixed rank widths without residual widening, level lot pads, no redundant fields.
 */
export type ZoneScale = 'small' | 'medium' | 'large'; // source: #3715
export type PathRank = 'access' | 'local' | 'central'; // source: #3715
export type LotSupport = 'land' | 'shore' | 'water'; // source: #3715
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
  readonly waterLevelTicks: Int32Array; // water surface, read on water cells (#3716)
}
/** Zone scale and footprint coverage per land lot in (0, 1] (source: #3715). */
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
  /** Whole blocks that the solver may move `center` to fit the ground; 0 when omitted. */
  readonly tolerance?: number;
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
  /** What lies at the water line, read for `shore` and `water` support (#3719). */
  readonly waterline?: Waterline;
}
/**
 * The hull at the water plane: a rectangle of footprint cells before rotation, `minX`/`minZ`
 * counted from the least footprint cell. Every hull cell stands on water at least `draftTicks`
 * deep. The rest of a footprint afloat is overhang: it needs free space and may not cut into
 * ground or water higher than the water under the hull.
 */
export interface Waterline {
  readonly minX: number;
  readonly minZ: number;
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly draftTicks: number;
  /** Side of the footprint, before rotation, that a lot afloat turns to the bank; else its entry. */
  readonly bankSide?: Cardinal;
}
/** Exact-count lot request; front names a path or plaza, or omits for all (#3715, #3718). */
export interface LotRequest {
  readonly sourceId: string;
  readonly front?: string;
  readonly count: number;
  readonly footprint: FootprintEnvelope;
  readonly support?: LotSupport; // where the footprint stands; land when omitted (#3715)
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
interface LotBase {
  readonly id: string;
  readonly sourceId: string;
  readonly rotation: QuarterTurn;
  readonly padTick: number;
  readonly bounds: Bounds2;
  readonly footprintBounds: Bounds2;
}
/** A lot entered from a street; on a shore it takes no yard, only its footprint and walk. */
export interface StreetLot extends LotBase {
  readonly support?: 'shore';
  readonly frontageId: string;
  readonly frontPathId: string;
  readonly entryNormal: Cardinal;
  readonly entryCell: WalkCell;
  readonly approachCells: readonly WalkCell[];
}
/** A lot afloat: no street (`front` is not read), no entry; `rotation` turns it to the bank. */
export type WaterLot = LotBase & { readonly support: 'water' };
export type LotBoundary = StreetLot | WaterLot;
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
  readonly bankDistance?: number; // no_shore_frontage: cardinal steps from a frontage to water
}
export type FrontageResult =
  | {
      readonly ok: true;
      readonly publicCells: readonly PublicCell[];
      readonly shoulders: readonly ShoulderCell[];
      readonly edges: readonly PublicEdge[];
      readonly lots: readonly LotBoundary[];
      readonly rootCell: WalkCell;
      /** Plazas that stand off their declared center, by how much, in ID order; else absent. */
      readonly movedPlazas?: readonly {
        readonly id: string;
        readonly dx: number;
        readonly dz: number;
      }[];
    }
  | { readonly ok: false; readonly error: FrontageError };
