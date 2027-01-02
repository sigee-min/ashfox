/**
 * World frontage solver types and rank/scale rules.
 * Owner: compiler/world/frontage (#3717).
 * Guarantees: immutable plain records, integer block X/Z, half-block Y ticks, street sections as
 * their class states them without residual widening, level lot pads, no redundant fields.
 */
import type { WorldBlockIntent } from '../../../project/world/intent';
import type { Run } from '../regional/volume';
import type { AccessFailureReason, AccessReservation } from '../access';

export type ZoneScale = 'small' | 'medium' | 'large'; // source: #3715
export type PathRank = 'access' | 'local' | 'central'; // source: #3715
export type LotSupport = WorldBlockIntent<'place'>['support'];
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
export type SurfaceKind = 'street' | 'bridge' | 'plaza' | 'junction' | 'crossing';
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
  /** Final solid runs. The street grade projects the connected ground. */
  readonly columns: readonly (readonly Run[])[];
  readonly heightTicks: Int32Array;
  readonly media: readonly (readonly Run[] | undefined)[];
}
/** The share of street frontage that is built on, by distance along the streets (#3715). */
export interface CoverCurve {
  readonly distance: readonly number[];
  readonly cover: readonly number[];
  readonly between: 'linear' | 'step';
}
export interface ZoneSpec {
  readonly id: string;
  readonly scale: ZoneScale;
  readonly cover: CoverCurve;
  /** Share of dead ends that join another street. */
  readonly loops: number;
  /** The plaza network distance, which the density curve reads, starts at; else the first by ID. */
  readonly civic?: string;
}
/** Widths at rising distances along a street; one sample for a constant width. */
export interface WidthProfile {
  readonly distance: readonly number[];
  readonly width: readonly number[];
  readonly widest: number;
  readonly narrowest: number;
}
/** What the solver reads of a street class, in whole blocks (source: #3715). */
export interface StreetClass {
  /** Cells across the travel way. */
  readonly profile: WidthProfile;
  /** Shortest straight run between two turns. */
  readonly bend: number;
  /** Steepest climb, rise over run. */
  readonly grade: number;
  /** The most cells a climb runs before a landing. */
  readonly flight: number;
  /** The shortest and longest level landing between two flights, in cells. */
  readonly landing: readonly [number, number];
  /** Least and most cells from the edge of the street to a facade. */
  readonly setback: readonly [number, number];
  readonly shoreLimit: number;
  readonly shoreWish: number;
  /** A quay: how far water may lie, and the most ticks a block of shore may step. */
  readonly waterfront?: { readonly reach: number; readonly steep: number };
  readonly turnCost: number;
  /** Longest deck of one bridge, and the room kept between two; 0 lays none. */
  readonly span: number;
  readonly crossingEvery?: number;
  /** Cells of each band beside the way, from the way outwards; 0 where the class has none. */
  readonly curb: number;
  readonly shoulder: number;
  readonly sidewalk: number;
  readonly verge: number;
  /** Width and depth of the square at a dead end. */
  readonly end: readonly [number, number];
  readonly junction?: {
    readonly size: readonly [number, number];
    readonly rank: PathRank;
    readonly arms: number;
  };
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
  readonly street: StreetClass;
  readonly from?: string;
  readonly to?: string;
  readonly links?: readonly string[];
}
/** One entrance of a structure, in footprint cells before rotation. */
export interface DoorSocket {
  readonly portId: string;
  /** The first doorway cell on the edge of the footprint; the width runs from it to the right. */
  readonly x: number;
  readonly z: number;
  /** Half blocks of the doorway above the pad. */
  readonly y: number;
  readonly outward: Cardinal;
  readonly width: number;
  readonly headroomTicks: number;
  /** The door swings out over the ground in front of it. */
  readonly swings: boolean;
}
/** Footprint envelope before rotation (source: #3718). */
export interface FootprintEnvelope {
  readonly heightTicks?: number;
  readonly sizeX: number;
  readonly sizeZ: number;
  /** The side turned to the street. */
  readonly face: Cardinal;
  /** Every door that gets a walk; the first is on the side `face` and lines up with the street. */
  readonly doors: readonly DoorSocket[];
  /**
   * Half-block ticks its plinth takes: the ground under it may stand that far above or below the
   * pad, and its walks may cut or fill that far.
   */
  readonly plinth: number;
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
  /** Side of the footprint, before rotation, that a lot afloat turns to the bank; else `face`. */
  readonly bankSide?: Cardinal;
}
/** Exact-count lot request; front names a path or plaza, or omits for all (#3715, #3718). */
export interface LotRequest {
  readonly sourceId: string;
  readonly front?: string;
  /** The side of the street `front` names: nearer water, or the other. */
  readonly side?: 'water' | 'land';
  readonly count: number;
  readonly footprint: FootprintEnvelope;
  readonly support?: LotSupport; // where the footprint stands; land when omitted (#3715)
}
export interface FrontageInput {
  readonly seed: number;
  readonly tileBlocks: number;
  /** Half-block ticks a street or a pad may stand above or below its ground. */
  readonly maxCutFill: number;
  /** Cells across the walk from a door to its street; read when a placement has doors. */
  readonly walkWidth?: number;
  readonly zone: ZoneSpec;
  readonly grid: UsableGrid;
  readonly paths: readonly PathInput[];
  readonly plazas?: readonly PlazaInput[];
  readonly placements?: readonly LotRequest[];
}
export interface PublicCell extends WalkCell {
  readonly id: string;
  readonly surface: SurfaceKind;
  readonly rank?: PathRank;
  readonly routeIds: readonly string[];
  readonly networkDistance: number;
}
export type Band = 'curb' | 'shoulder' | 'sidewalk' | 'verge';
/** A cell beside a travel way. */
export interface SideCell extends WalkCell {
  readonly id: string;
  readonly routeId: string;
  readonly band: Band;
}
/** A square the streets made: at a dead end, or where great streets meet. */
export interface StreetSquare {
  readonly id: string;
  readonly pathId: string;
  readonly kind: 'end' | 'junction';
  readonly bounds: Bounds2;
  readonly y: number;
}
export interface PublicEdge {
  readonly id: string;
  readonly pathId: string;
  /** The path whose class gives the street its section. */
  readonly classPathId: string;
  readonly rank: PathRank;
  readonly profile: WidthProfile;
  readonly centerline: readonly WalkCell[];
  /** The distance of each cell of the centre line along the way. */
  readonly along: readonly number[];
  readonly crossings: readonly Cell2[];
}
interface LotBase {
  readonly id: string;
  readonly sourceId: string;
  readonly rotation: QuarterTurn;
  readonly padTick: number;
  readonly bounds: Bounds2;
  readonly footprintBounds: Bounds2;
}
/** The stretch of a street or a square that a lot fronts; every door of the lot ends on it. */
export interface FrontInterval {
  /** A street edge, or the plaza. */
  readonly edgeId: string;
  /** Which side of the edge the lot is on, seen along `tangent`: 1 right, -1 left. */
  readonly side: -1 | 1;
  /** The way the frontage runs at the lot, one of the eight headings of a street. */
  readonly tangent: Cardinal;
  /** First and last station along the edge, in cells. */
  readonly from: number;
  readonly to: number;
}
/** A door with the walk that was found for it before its lot was taken. */
export interface LotDoor {
  readonly portId: string;
  /** The first doorway cell; `y` is its tick. */
  readonly threshold: WalkCell;
  readonly outward: Cardinal;
  readonly width: number;
  /** The public cell the walk arrives on, and its station along the frontage. */
  readonly targetId: string;
  readonly station: number;
  /** Half blocks the door stands above that cell. */
  readonly climb: number;
  /** Steps of the walk. */
  readonly length: number;
}
/** A lot entered from a street; on a shore it takes no yard, only its footprint and walks. */
export interface StreetLot extends LotBase {
  readonly support?: 'shore';
  /** The public cell the lot is set from. */
  readonly frontageId: string;
  readonly frontPathId: string;
  readonly entryNormal: Cardinal;
  /** The footprint cell that faces the street, under the middle of the first door. */
  readonly entryCell: WalkCell;
  readonly interval: FrontInterval;
  readonly doors: readonly LotDoor[];
}
/** A lot afloat: no entry or door walk; `rotation` turns it to the bank. */
export type WaterLot = LotBase & { readonly support: 'water' };
export type LotBoundary = StreetLot | WaterLot;
export type FrontageErrorCode =
  | 'invalid_input'
  | 'rank_scale'
  | 'central_hub'
  | 'slope'
  | 'disconnected'
  | 'no_frontage'
  | 'unsatisfied_lot'
  | 'search_exhausted';
export interface FailIds {
  readonly lotId?: string;
  readonly requestId?: string;
  readonly pathId?: string;
}
export interface DoorBlock extends WalkCell {
  readonly portId: string;
  readonly reason: AccessFailureReason;
  readonly sourceId?: string;
}
export interface FrontageError extends FailIds {
  readonly code: FrontageErrorCode;
  readonly constraint: string;
  readonly required?: number;
  readonly available?: number;
  readonly bankDistance?: number; // no_shore_frontage: cardinal steps from a frontage to water
  /** door_unreachable: the door that no walk reached, and what stood in its way. */
  readonly door?: DoorBlock;
  /**
   * search_exhausted: the houses that stand of those asked, and the places the footprint left
   * over has on dry level ground, by what bars them.
   */
  readonly layout?: {
    readonly stand: number;
    readonly asked: number;
    readonly size: readonly [number, number];
    readonly free: number;
    readonly water: number;
    readonly slope: number;
    readonly taken: number;
  };
}
export type FrontageResult =
  | {
      readonly ok: true;
      readonly publicCells: readonly PublicCell[];
      readonly sides: readonly SideCell[];
      readonly squares: readonly StreetSquare[];
      readonly edges: readonly PublicEdge[];
      readonly lots: readonly LotBoundary[];
      /** The walks of every door, shaped over the finished streets. */
      readonly walk: readonly AccessReservation[];
      readonly rootCell: WalkCell;
      /** What the search spent: routes searched, cells expanded, street stretches kept. */
      readonly effort: {
        readonly routes: number;
        readonly expansions: number;
        readonly stretches: number;
      };
      /**
       * The lots that name a front and stand on an extension of it, since what the author wrote of
       * it is full; else absent.
       */
      readonly extended?: readonly { readonly sourceId: string; readonly count: number }[];
      /** Plazas that stand off their declared center, by how much, in ID order; else absent. */
      readonly movedPlazas?: readonly {
        readonly id: string;
        readonly dx: number;
        readonly dz: number;
      }[];
    }
  | { readonly ok: false; readonly error: FrontageError };
