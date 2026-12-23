/**
 * Records of the regional plan (#3719): input, macro plan, failure and region tiles.
 * Positions are integer blocks in X and Z and half-block ticks in Y, from the terrain centre.
 */
import type { CompiledModel } from '../../../model/compiled';
import type { SourceSpan } from '../../../project/source/contract';
import type {
  WorldActorBehaviour,
  WorldBlockIntent,
  WorldIntent,
  WorldPack,
} from '../../../project/world/intent';
import type { AccessFailureReason, CardinalDir, WalkCell, WalkSurfaceKind } from '../access';
import type { Bounds2, PublicCell, QuarterTurn } from '../frontage';
import type { CatchmentSummary, RegionTerrainSpec, RegionTile, SignedTile } from '../regions';
import type { StructureGrid } from '../../structure/contract';

export type StructureShapeGrid = Pick<
  StructureGrid,
  'size' | 'originY' | 'states' | 'voxels' | 'openings'
>;
export type RegionalPack = WorldPack<StructureShapeGrid>;
/** A prop or actor file as the build compiles it. */
export type ObjectSource = CompiledModel | StructureShapeGrid;
export type Support = WorldBlockIntent<'place'>['support'];

export interface RegionalInput {
  readonly intent: WorldIntent;
  readonly packs: readonly RegionalPack[];
  /** The compiled file of a prop or actor; the build compiles these files anyway. */
  readonly objectOf: (source: string) => ObjectSource;
}

export type GroundKind = PublicCell['surface'] | 'shoulder' | 'walk';

/** A cell whose ground the plan sets; `y` is its upper face. */
export interface GroundCell extends WalkCell {
  readonly surface: GroundKind;
  readonly shape: WalkSurfaceKind;
  readonly facing: CardinalDir | null;
  /** Pack id of the paving of its path or plaza. */
  readonly paving?: string;
  /** Layer of that paving, in source order. */
  readonly material?: number;
}

export interface PlacedDoor {
  /** `${structure id}/${port id}`. */
  readonly id: string;
  /** Where the walk starts, on the edge of the footprint. */
  readonly threshold: WalkCell;
  readonly outward: CardinalDir;
  readonly width: number;
  /** Public cell that the walk reaches. */
  readonly targetId: string;
}

export interface PlacedStructure {
  /** The one ID of the placement, also for its doors, interior, routes and navigation. */
  readonly id: string;
  readonly blockSymbol: string;
  readonly packId: string;
  /** Number of the placement within its block, from 0; it picks `use[ordinal % length]`. */
  readonly ordinal: number;
  readonly support: Support;
  /** World cell of the structure cell (0, 0) on the ground under it. */
  readonly origin: WalkCell;
  readonly rotation: QuarterTurn;
  readonly footprint: Bounds2;
  /** The level yard at `origin.y` around the footprint. */
  readonly lot: Bounds2;
  /** Absent afloat. */
  readonly frontPathId?: string;
  /** Upper face of its highest block. */
  readonly topTick: number;
  /** Null with `connect = none`. */
  readonly door: PlacedDoor | null;
}

export interface PlacedObject {
  readonly id: string;
  readonly kind: 'prop' | 'actor';
  readonly blockSymbol: string;
  readonly packId: string;
  readonly origin: WalkCell;
  /** Towards the path or plaza it follows; inside a zone, from the seed. */
  readonly facing: CardinalDir;
  readonly footprint: Bounds2;
  readonly heightTicks: number;
  readonly behaviour?: WorldActorBehaviour;
}

/** A flying group: it wheels round `home` within `radius`, at one altitude in every tile. */
export interface FlightGroup {
  readonly id: string;
  readonly zoneId: string;
  readonly blockSymbol: string;
  readonly packId: string;
  readonly count: number;
  readonly home: { readonly x: number; readonly z: number };
  readonly radius: number;
  /** What one flyer reaches to each side. */
  readonly reach: number;
  readonly altitude: number;
  /** Least free height between the lowest swept point and anything under it. */
  readonly clearance: number;
  readonly extent: { readonly down: number; readonly up: number };
  /** The swept area. */
  readonly bounds: Bounds2;
  readonly behaviour?: WorldActorBehaviour;
}

export interface ZonePlan {
  readonly id: string;
  readonly bounds: Bounds2;
  readonly ground: readonly GroundCell[];
  readonly structures: readonly PlacedStructure[];
  readonly objects: readonly PlacedObject[];
}

export interface RegionalStats {
  readonly frontageSolves: number;
  readonly accessBatches: number;
  /** Lot entries barred because their door could not be reached. */
  readonly barredEntries: number;
  /** Times a place block had to turn to another front port. */
  readonly portChanges: number;
  /** Region tiles generated to lay out the zones. */
  readonly terrainTiles: number;
  readonly largestZoneCells: number;
  /** Spacing steps of a `populate along` with no free cell beside the path. */
  readonly skippedSpacings: number;
}

/** What one region tile holds or is reached by. */
export interface TileContent {
  readonly ground: GroundCell[];
  readonly structures: PlacedStructure[];
  readonly objects: PlacedObject[];
  readonly flights: FlightGroup[];
}

export interface RegionalPlan {
  readonly seed: number;
  readonly terrain: RegionTerrainSpec;
  readonly summary: CatchmentSummary;
  readonly zones: readonly ZonePlan[];
  readonly flights: readonly FlightGroup[];
  /** By `tx,tz`. */
  readonly tiles: ReadonlyMap<string, TileContent>;
  readonly stats: RegionalStats;
}

export interface RegionalError {
  readonly code: string;
  readonly message: string;
  readonly span: SourceSpan;
  readonly lotId?: string;
  readonly portId?: string;
  readonly obstacle?: WalkCell & {
    readonly reason: AccessFailureReason | 'below-water' | 'shallow-water';
    readonly sourceId?: string;
  };
}

export class RegionalFailure extends Error {
  constructor(readonly detail: RegionalError) {
    super(detail.message);
  }
}

export type RegionalResult =
  | { readonly ok: true; readonly plan: RegionalPlan }
  | { readonly ok: false; readonly error: RegionalError };

export interface RegionalTile {
  readonly tile: SignedTile;
  readonly terrain: RegionTile;
  /** Terrain heights with the ground and the level lots of the plan. */
  readonly heights: Int32Array;
  readonly ground: readonly GroundCell[];
  /** Structures and objects whose origin lies in this tile. */
  readonly structures: readonly PlacedStructure[];
  readonly objects: readonly PlacedObject[];
  /** Flocks whose home lies in this tile. */
  readonly flights: readonly FlightGroup[];
  /** IDs owned by neighbour tiles that reach into this one. */
  readonly references: readonly string[];
}
