/**
 * Records of the regional plan (#3719): input, macro plan, failure and region tiles.
 * Positions are integer blocks in X and Z and half-block ticks in Y, from the terrain centre.
 */
import type { ResolvedSupport } from '../support';
import type { Run, TerrainField } from './volume';
import type { AshfoxSettings } from '../../../settings';
import type { CompiledModel } from '../../../model/compiled';
import type { SourceSpan } from '../../../project/source/contract';
import type { LookBlockSpec } from '../../../project/directory/lookDecl';
import type {
  WorldActorBehaviour,
  WorldAmbienceRule,
  WorldBlockIntent,
  WorldDecoration,
  WorldIntent,
  WorldPack,
  WorldSurfaceLayer,
} from '../../../project/world/intent';
import type { AccessFailureReason, CardinalDir, WalkCell, WalkSurfaceKind } from '../access';
import type { Band, Bounds2, QuarterTurn, SurfaceKind } from '../frontage';
import type {
  riversBeyond,
  CatchmentSummary,
  RegionGround,
  RegionTerrainSpec,
  SignedTile,
} from '../regions';
import type { StructureGrid } from '../../structure/contract';

export type StructureShapeGrid = Pick<
  StructureGrid,
  'size' | 'originY' | 'states' | 'voxels' | 'openings' | 'sockets' | 'rooms'
>;
export type RegionalPack = WorldPack<StructureShapeGrid>;
export interface House {
  readonly grid: StructureShapeGrid;
  /** Faces that may carry vines, in the structure's own directions. */
  readonly vines: readonly string[];
}
/** A prop or actor file as the build compiles it. */
export type ObjectSource =
  | (CompiledModel & {
      readonly blockId?: string;
      readonly lightAnchors?: readonly import('../../../hooks/contract').CompiledAnchor[];
    })
  | StructureShapeGrid;
export type Support = WorldBlockIntent<'place'>['support'];

export interface RegionalInput {
  readonly intent: WorldIntent;
  readonly packs: readonly RegionalPack[];
  /** The compiled file of a prop or actor; the build compiles these files anyway. */
  readonly objectOf: (source: string) => ObjectSource;
  /** Stated settings: water fields, the factor on ground plants and the block textures. */
  readonly water?: AshfoxSettings['water'];
  readonly floraDensity?: number;
  readonly blocks?: AshfoxSettings['blocks'];
}

export type GroundKind = SurfaceKind | Band | 'walk' | 'quay';

/** A cell whose ground the plan sets; `y` is its upper face. */
export interface GroundCell extends WalkCell {
  readonly surface: GroundKind;
  readonly shape: WalkSurfaceKind;
  readonly facing: CardinalDir | null;
  /** Pack id of the paving of its path or plaza. */
  readonly paving?: string;
  /** Layer of that paving, in source order. */
  readonly material?: number;
  /** Of a quay: the surface and layer that the sides of its column show under the paving. */
  readonly face?: { readonly paving: string; readonly material: number };
}

/**
 * A cell whose ground a building sets or faces: a `bearing` one carries it, the others are cut
 * back to it or hold back the cut.
 */
export interface ContactCell extends WalkCell {
  readonly bearing: boolean;
  /** The foundation surface and layer that the sides of the column show. */
  readonly face?: GroundCell['face'];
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
  readonly binding: ResolvedSupport;
  /** World cell of the structure cell (0, 0) on the ground under it. */
  readonly origin: WalkCell;
  readonly rotation: QuarterTurn;
  readonly footprint: Bounds2;
  /** The place reserved for it: the footprint and what belongs to it. */
  readonly lot: Bounds2;
  /** Absent afloat. */
  readonly frontPathId?: string;
  /** Lower face of its lowest layer; below `origin.y` it has a basement. */
  readonly bottomTick: number;
  /** Upper face of its highest block. */
  readonly topTick: number;
  /** One per entrance; none afloat. */
  readonly doors: readonly PlacedDoor[];
}

/** A cell beside a footprint, counted from its least corner, and the lowest tick reached over it. */
export type Hanging = readonly [x: number, z: number, ticks: number];

export interface PlacedObject {
  readonly anchor: readonly [number, number];
  readonly cell?: { readonly id: string; readonly state: number };
  readonly binding: ResolvedSupport;
  readonly id: string;
  readonly kind: 'prop' | 'actor' | 'block';
  readonly blockSymbol: string;
  readonly packId: string;
  readonly origin: WalkCell;
  /** Towards the path or plaza it follows; inside a zone, from the seed. */
  readonly facing: CardinalDir;
  readonly footprint: Bounds2;
  readonly heightTicks: number;
  /** Set for a thing that reaches beyond its footprint. */
  readonly hanging?: readonly Hanging[];
  readonly behaviour?: WorldActorBehaviour;
  /**
   * A floating thing or a span: `origin.y` is the water surface, where y = 0 of the source goes,
   * and the footprint holds the whole envelope of the source, not only its base.
   */
  readonly waterline?: true;
}

/** A surface as the plan holds it; the selector reads `id`, `patchBlocks` and `layers`. */
export interface PlanSurface {
  readonly id: string;
  readonly patchBlocks: number;
  readonly layers: readonly WorldSurfaceLayer[];
  readonly decoration?: WorldDecoration;
}

/** What a column is, as the index in `TileColumns.role`; `built` holds a constructed surface. */
export const GROUND_ROLES = ['top', 'shore', 'rock', 'bed', 'built'] as const;
export type GroundRole = Exclude<(typeof GROUND_ROLES)[number], 'built'>;

export type SurfaceCover = Pick<
  NonNullable<WorldIntent['covers']>[number],
  'ring' | 'exclude' | 'elevation' | 'water_depth' | 'fade'
> & {
  readonly family: GroundFamily;
  readonly patch: number;
  readonly salt: number;
};
export interface CoverCell {
  readonly wet: SurfaceCover[];
  readonly dry: SurfaceCover[];
}
export interface PlanGround {
  readonly cover?: {
    readonly x: number;
    readonly z: number;
    readonly rows: ReadonlyMap<number, ReadonlyMap<number, CoverCell>>;
  };
  readonly domain: GroundFamily;
  readonly families: ReadonlyMap<string, GroundFamily>;
  readonly shoreBlocks: number;
  /** Lattice spacing in blocks of the noise that mixes the families. */
  readonly patchBlocks: number;
}
export interface GroundFamily {
  /** Index in `surfaces` of each role and of the soil under the skin. */
  readonly surfaceOf: Readonly<Record<GroundRole | 'soil', number>>;
  /** Depth of `soil` below the skin; further down lies the surface of `rock`. */
  readonly soilDepthTicks: number;
  /** Cardinal steps from water up to which dry ground is shore. */
  readonly shoreBlocks: number;
  /** Rise over run from which dry ground is rock. */
  readonly rockSlope?: number;
}

/** One entry per column of a tile, row by row, `z * tileBlocks + x` from its least corner. */
export interface GroundChoice {
  /** Changes below the first rock band, ordered from top to bottom. */
  readonly beds?: readonly {
    readonly high: number;
    readonly rockId: number;
    readonly rock: number;
  }[];
  readonly soilId: number;
  readonly rockId: number;
  readonly soilDepth: number;
  readonly role: number;
  readonly surface: number;
  readonly layer: number;
  readonly soil: number;
  readonly rock: number;
}

export interface TileColumns {
  readonly planting?: Uint8Array;
  readonly soilId: Uint8Array;
  readonly rockId: Uint8Array;
  readonly soilDepth: Uint16Array;
  readonly strata: ReadonlyMap<number, ReadonlyMap<number, GroundChoice>>;
  /** Index in `GROUND_ROLES`. */
  readonly role: Uint8Array;
  /** Index in `surfaces` of the skin, and its layer. */
  readonly surface: Uint8Array;
  readonly layer: Uint8Array;
  /** Layer of the soil surface and of the rock surface under this column. */
  readonly soil: Uint8Array;
  readonly rock: Uint8Array;
}

/** The decorations of one kind in one tile: column indices and quarter turns. */
export type DecorationGroup = WorldDecoration & {
  readonly cells: Uint32Array;
  readonly turns: Uint8Array;
};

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

/** Where a visitor stands on a street and the middle of the plaza they look at. */
export interface PlazaView {
  readonly eye: WalkCell;
  readonly middle: WalkCell;
}

/** An authored preview with `at` and `target` by name, else the view of the first plaza. */
export type PlanStart = { readonly preview: string } | { readonly view: PlazaView };

/** What the class of a street keeps free over a cell of its way or of a band beside it. */
export interface Headroom {
  readonly x: number;
  readonly z: number;
  readonly ticks: number;
}

export interface ZonePlan {
  readonly id: string;
  readonly bounds: Bounds2;
  readonly ground: readonly GroundCell[];
  readonly headroom: readonly Headroom[];
  readonly contacts: readonly ContactCell[];
  readonly structures: readonly PlacedStructure[];
  readonly objects: readonly PlacedObject[];
  /** The file of each prop that its streets and squares set, by its id. */
  readonly kit: ReadonlyMap<string, string>;
  /** Of the first plaza of this zone, in source order. */
  readonly view?: PlazaView;
}

export interface RegionalStats {
  readonly frontageSolves: number;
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
  readonly cuts: Map<number, Run[]>;
  readonly ground: GroundCell[];
  readonly contacts: ContactCell[];
  readonly structures: PlacedStructure[];
  readonly objects: PlacedObject[];
  readonly flights: FlightGroup[];
}

export interface RegionalPlan {
  /** Weather and ambience apply to every contributor with their full combined weight. */
  readonly field: TerrainField &
    Pick<LookBlockSpec, 'weather'> & {
      /** The rules of the world audio, as written there. */
      readonly ambience: readonly WorldAmbienceRule[];
    };
  readonly seed: number;
  readonly terrain: RegionTerrainSpec;
  readonly summary: CatchmentSummary;
  readonly exterior?: {
    readonly rootLevel: number;
    readonly rivers: ReturnType<typeof riversBeyond>;
  };
  readonly surfaces: readonly PlanSurface[];
  readonly ground: PlanGround;
  /** What the author should hear about; none of it stops the build. */
  readonly warnings: readonly {
    readonly severity: 'warning';
    readonly code: string;
    readonly file: string;
    readonly message: string;
  }[];
  readonly zones: readonly ZonePlan[];
  readonly start: PlanStart;
  /** The kinds of water the world can show, in the order of the bodies of its scene. */
  readonly waterKinds: readonly number[];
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
    readonly reason: AccessFailureReason | 'below-water';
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

export interface MediumRun extends Run {
  readonly kind: number;
  readonly id: string;
  readonly surface: number;
  readonly outlet: string | null;
  readonly effect: string | null;
  readonly direction: readonly [number, number, number];
}

export interface RegionalTile {
  readonly media: readonly (readonly MediumRun[] | undefined)[];
  readonly solids: readonly (readonly Run[] | undefined)[];
  readonly tile: SignedTile;
  readonly terrain: RegionGround;
  /** Terrain heights with the ground and the building contacts of the plan. */
  readonly heights: Int32Array;
  readonly columns: TileColumns;
  readonly decorations: readonly DecorationGroup[];
  readonly ground: readonly GroundCell[];
  readonly contacts: readonly ContactCell[];
  /** Structures and objects whose origin lies in this tile. */
  readonly structures: readonly PlacedStructure[];
  readonly objects: readonly PlacedObject[];
  /** Flocks whose home lies in this tile. */
  readonly flights: readonly FlightGroup[];
  /** Placements owned elsewhere that overlap this tile. */
  readonly references: readonly (PlacedStructure | PlacedObject)[];
}
