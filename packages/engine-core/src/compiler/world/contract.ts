import { forestTier, streetZone } from '../../../../library/sdk/language/world';
import { SourceFailureError } from '../../project/source/failure';
import { standardPath, standardSpecifier } from '../../project/stdlib/defaults';
import { createRecordScope, type RecordScope } from '../../project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import {
  gateAssembly,
  type SettlementSite,
  type TerrainDimensions,
} from '../../../../library/sdk/language/world';
import { hangingEmissions } from '../../../../library/sdk/language/interior';
import type {
  WorldWeatherEffect,
  WorldAmbientPresetMap,
} from '../../../../library/sdk/spec/ambient';
import type {
  WorldLightEnclosure,
  WorldLightFixture,
} from '../../../../library/sdk/spec/lightFixtures';
import type { ROAD_TILE_ROLES } from '../../../../library/sdk/spec/roadSurfaces';
import type { WorldPrecipKind } from '../../../../library/sdk/spec/wetness';
import type { WorldAmbienceWire } from '../../../../../packages/library/sdk/spec/ambience';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import type { WorldStagePolicy } from '../../../../../packages/library/sdk/spec/timeStages';
import type {
  ResolvedWater,
  WorldAmbientEmitter,
  WorldTimeStage,
} from '../../../../../packages/library/sdk/spec/worldManifest';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { FloraCellId } from '../../project/directory/worldFlora';
import type { SettlementTheme } from '../../project/program/syntax/schemas';
import type { RecordEntry } from '../../project/stdlib/records';
import type { CardinalFacing } from '../../project/structure/contract';
import type { WorldBoulevardMedian } from '../../project/world/boulevard/contract';
import type {
  NaturalPropFamily,
  TreeSpeciesId,
  WorldBiomeId,
  WorldCaveLighting,
  WorldChamberPillars,
  WorldClimate,
  WorldDistrictRole,
  WorldLandmarkKind,
  WorldRoadSurface,
  WorldRouteKind,
  WorldSettlementPalette,
  WorldSettlementTier,
  WorldSourceUnit,
  WorldVillageCenter,
  WorldVillageDressing,
  WorldVillagePlan,
} from '../../project/world/contract';
import type { WorldEncounterSpec, WorldZoneBounds } from '../../project/world/zone/contract';
import type { CameraViews } from '../camera/views';
import type { SpriteProduct } from '../sprite/contract';
import type {
  EmissiveAliases,
  StructureCustomPlacement,
  StructureGrid,
} from '../structure/contract';
import type { BlockDescriptor } from '../structure/tiles/blocks';
import type { BuildingTraits } from '../structure/tiles/catalog';
import type { TrimOrientedQuad } from '../structure/trim/trimEaves';
import type { CrownLobe } from '../tree/crownLobes';
import type { TreeHierarchy } from '../tree/treeHierarchy';

export interface PlacementPart {
  readonly center: readonly [number, number, number];
  readonly footprint: readonly [number, number];
  readonly height: number;
}

export interface PlacementGeometry {
  readonly clearance?: number;
  readonly footprint: readonly [number, number];
  readonly pivot: readonly [number, number, number];
  readonly height: number;
  readonly parts?: readonly PlacementPart[];
}

export interface LocalBoxTrim {
  readonly kind: 'box';
  readonly low: Vec3;
  readonly high: Vec3;
  readonly tile: string;
  readonly skip: number;
}

export interface OrientedTrim {
  readonly kind: 'oriented';
  readonly tile: string;
  readonly quad: TrimOrientedQuad;
}

export type LocalTrim = LocalBoxTrim | OrientedTrim;

export interface Silhouette {
  readonly offset: readonly [number, number];
  readonly footprint: readonly [number, number];
  readonly height: number;
  readonly surface: string;
}

type StampKitSlot = RecordEntry<'stamp_kit'>['value']['slots'][number];
type StampKitPieces = Partial<
  Record<StampKitSlot['name'], { ref: string; repeat: StampKitSlot['repeat'] }>
>;
export type StampKits = Readonly<Record<string, StampKitPieces> & { fort: StampKitPieces }>;

export interface PropSpec {
  readonly pole?: RecordEntry<'world_fixture'>['value']['pole'];
  readonly paints?: readonly string[];
  readonly light?: RecordEntry<'fixture_light'>['value'];
  readonly lights?: readonly {
    readonly id: string;
    readonly position: readonly [number, number, number];
    readonly color: string;
  }[];
  readonly geometry?: PlacementGeometry;
  readonly pursuit?: ResidentPursuit;
  readonly kind: string;
  readonly half: readonly [number, number];
  readonly emitsLight?: true;
  readonly blocksCrown?: true;
  readonly structure?: { readonly id: string; readonly heightM: number };
  readonly solidM?: number;
  readonly hangs?: true;
  readonly mountHeightM?: readonly [number, number];
  readonly underfoot?: true;
  readonly modern?: true;
}

export type FixtureCatalog = Readonly<Record<string, PropSpec>>;

export type NaturalPropSpecies = 'rock' | 'log' | 'shrub';

export interface NaturalPropMeta {
  readonly family: NaturalPropFamily;
  readonly salt: number;
  readonly structureRef: `nature/${NaturalPropFamily}`;
  readonly variants: readonly string[];
  readonly tags: readonly string[];
  readonly species: NaturalPropSpecies;
}

export interface NaturalProfiles {
  readonly designs: Readonly<Record<string, string>>;
  readonly families: Readonly<Record<string, NaturalPropMeta>>;
}

export interface VariantCells {
  readonly bounds: readonly [number, number, number, number, number, number] | null;
  readonly canopyClearanceM: number | null;
  readonly rootFootprint: readonly number[];
  readonly cells: readonly number[];
  readonly heightM: number;
  readonly maxRadius: number;
}

export interface WorldTreeVariant extends VariantCells {
  readonly grain: readonly number[];
  readonly design: string;
  readonly palette: readonly string[];
  readonly trunk: readonly number[];
  readonly lobes?: readonly CrownLobe[];
  readonly hierarchy?: TreeHierarchy;
}

export type WorldNaturalCatalog = Readonly<
  Partial<Record<NaturalPropFamily, readonly WorldTreeVariant[]>>
>;

export type WorldTreeCatalog = Readonly<
  Partial<Record<TreeSpeciesId, readonly WorldTreeVariant[]>>
>;

export interface TreeSpeciesMeta {
  readonly tags: readonly string[];
  readonly tier: keyof typeof TREE_SCALE_TIERS;
  readonly salt: number;
  readonly speciesId: TreeSpeciesId;
  readonly structureRef: `trees/${TreeSpeciesId}`;
  readonly variants: readonly string[];
  readonly minHeightM: number;
  readonly maxHeightM: number;
  readonly minSpreadM: number;
  readonly maxSpreadM: number;
  readonly minTrunkSectionM2: number;
  readonly maxTrunkSectionM2: number;
  readonly minClearanceM: number;
  readonly defaultLeafSpecies: string | null;
  readonly barkLayer: string;
  readonly barkBlock: string;
  readonly yardWeights: readonly {
    readonly min?: number;
    readonly below?: number;
    readonly weight: number;
  }[];
  readonly biomeWeights: Readonly<Partial<Record<WorldBiomeId, number>>>;
}

export interface TreeProfiles {
  readonly species: Readonly<Record<string, TreeSpeciesMeta>>;
}

export type Growth = TreeProfiles & NaturalProfiles;

export interface BiomeProfile {
  readonly id: string;
  readonly strata: RegisteredTile[] | undefined;
  readonly debug: readonly [number, number, number];
  readonly plants: boolean;
  readonly climate: RecordEntry<'biome'>['value']['climate'];
  readonly splat: NonNullable<RecordEntry<'biome'>['value']['splat']>;
  readonly base: RegisteredTile;
  readonly slot: RegisteredTile;
  readonly embankment: RegisteredTile;
  readonly damp: RegisteredTile;
  readonly horizon: RecordEntry<'biome'>['value']['horizon'];
  readonly rules: {
    tile: RegisteredTile;
    when: RecordEntry<'terrain_rule'>['value']['when'];
  }[];
  readonly grain: boolean;
  readonly start: { readonly skip: number; readonly river: readonly [number, number] } | undefined;
}

export type BiomeProfiles = BiomeProfile[];

export interface ClimateProfile {
  readonly label: string;
  readonly temperature: number;
  readonly humidity: number;
  readonly submerged: number;
  readonly channel: number;
  readonly exposed: number;
  readonly shore: number | undefined;
  readonly frozen:
    | {
        readonly index: number;
        readonly thresholds: NonNullable<RecordEntry<'climate_profile'>['value']['snow_line']>;
      }
    | undefined;
  readonly cover: readonly {
    readonly index: number;
    readonly temp: number;
    readonly max: number;
    readonly min: number;
    readonly fertility: number;
  }[];
  readonly fallback: number;
}

export type RoadBindings = Readonly<
  typeof ROAD_TILE_ROLES & {
    readonly arch: RegisteredTile;
    readonly sand: RegisteredTile;
    readonly masonry: RegisteredTile;
    readonly weathered: RegisteredTile;
    readonly embankment: RegisteredTile;
    readonly damp: RegisteredTile;
  }
>;

export interface TerrainProfiles {
  readonly biomes: BiomeProfiles;
  readonly climates: readonly ClimateProfile[];
  readonly labels: readonly string[];
  readonly primary: number;
  readonly ranges: readonly (NonNullable<RecordEntry<'biome'>['value']['climate']> & {
    readonly index: number;
  })[];
  readonly roadBindings: RoadBindings;
}

export type {
  SettlementSite,
  SettlementTheme,
  WorldBiomeId,
  WorldLightEnclosure,
  WorldLightFixture,
};
export type BridgeProfile = RecordEntry<'bridge_profile'>['value'];

export interface WorldCompiledPoi {
  readonly treeDesign?: string;
  readonly name: string;
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
}

export interface WorldGatePortal {
  readonly id: string;
  readonly roadName: string;
  readonly position: readonly [number, number, number];
  readonly outwardDir: readonly [number, number];
  readonly width: number;
}

export interface WorldCompiledRetainingWall {
  readonly id: string;
  readonly start: readonly [number, number];
  readonly end: readonly [number, number];
  readonly topY: number;
  readonly bottomY: number;
  readonly thickness: number;
  readonly style: 'masonry' | 'quay';
}

export interface WorldCompiledStaircase {
  readonly id: string;
  readonly start: readonly [number, number, number];
  readonly end: readonly [number, number, number];
  readonly width: number;
  readonly stepCount: number;
}

/**
 * One imported kit structure (`alias`, or `alias.design` for a kit design slice) stamped at a
 * voxel-aligned frame through the world `StructureGrid` stamper (fort towers, gatehouses and
 * modular bridge slices). `structure` keys `WorldProduct.structures`.
 */
export interface WorldKitStamp {
  readonly structure: string;
  /** Structure frame centre: X/Z on the footprint centre, Y on the authored ground plane. */
  readonly position: readonly [number, number, number];
  readonly facingDeg: 0 | 90 | 180 | 270;
  /** Structure-local `[width, depth]` before applying `facingDeg`. */
  readonly footprint: readonly [number, number];
}

export interface WorldCompiledFortification {
  readonly perimeter: readonly (readonly [number, number])[];
  readonly wallSegments: readonly {
    readonly id: string;
    readonly start: readonly [number, number];
    readonly end: readonly [number, number];
    readonly baseY: number;
    readonly topY: number;
    readonly thickness: number;
  }[];
  readonly towers: readonly {
    readonly id: string;
    readonly pos: readonly [number, number];
    readonly baseY: number;
    readonly topY: number;
    readonly radius: number;
    readonly kind: 'corner' | 'interval' | 'gate_flank';
  }[];
  readonly gatehouses: readonly {
    readonly id: string;
    readonly roadName: string;
    readonly pos: readonly [number, number];
    readonly facingDeg: number;
    readonly portalWidth: number;
    readonly baseY: number;
    readonly topY: number;
  }[];
  /** `fort_bastion_tower` / `fort_gatehouse` kit stamps of the towers and gatehouses. */
  readonly kit?: readonly WorldKitStamp[];
}

export interface WorldCompiledQuay {
  readonly id: string;
  readonly start: readonly [number, number];
  readonly end: readonly [number, number];
  readonly topY: number;
  readonly bottomY: number;
  readonly pierDir?: readonly [number, number];
  readonly pierLength?: number;
}

export interface WorldCompiledFarmPlot {
  readonly id: string;
  readonly parcelId: string;
  readonly center: readonly [number, number];
  readonly facingDeg: number;
  readonly size: readonly [number, number];
  readonly elevation: number;
  readonly cropKind: string;
}

export interface WorldInfrastructureCollider {
  readonly id: string;
  readonly kind:
    | 'wall'
    | 'tower'
    | 'gate_pier'
    | 'gate_lintel'
    | 'retaining_wall'
    | 'quay'
    | 'cave_floor'
    | 'cave_wall'
    | 'cave_ceiling'
    | 'portal_arch';
  readonly center: readonly [number, number, number];
  readonly halfExtents: readonly [number, number, number];
  readonly yawDeg: number;
}

/** One stacked tower module above a podium placement: compiled structure id and its lift. */
export interface WorldPlacementStackLevel {
  readonly structure: string;
  /** Height above the podium frame where this module's frame sits. */
  readonly yOffset: number;
}

/** Shaft/crown frame on the podium: local x offset to the shaft centre and shared footprint. */
export interface WorldPlacementStackFrame {
  readonly offsetX: number;
  readonly footprint: readonly [number, number];
}

/** Sealed tower stack on a podium placement: ordered modules and their shared shaft/crown frame. */
export interface WorldPlacementStack {
  readonly levels: readonly WorldPlacementStackLevel[];
  readonly frame: WorldPlacementStackFrame;
}

export interface WorldTimeStageSpec {
  readonly stage: WorldTimeStage;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly skyColor: string;
  readonly horizonColor: string;
  readonly fogColor: string;
  readonly fogDensity: number;
  readonly ambientRgb: readonly [number, number, number];
}

export interface WorldWeatherPresetSpec {
  readonly preset: string;
  readonly climates: readonly WorldClimate[];
  readonly fogMultiplier: number;
  readonly windSpeed: number;
  readonly precipIntensity: number;
  readonly precipKind: WorldPrecipKind;
}

export interface WorldNightLight {
  readonly id: string;
  readonly sourceKind: 'building' | 'poi' | 'landmark' | 'cave';
  readonly fixture: WorldLightFixture;
  readonly position: readonly [number, number, number];
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
  readonly flicker?: number;
  readonly shadow?: boolean;
  /** Interior and cave lights only: a light pool reserves them for a viewer inside this box. */
  readonly enclosure?: WorldLightEnclosure;
}

export interface WorldLivingState extends WorldStagePolicy {
  /** Time stage the authored atmosphere anchors; runtimes start here. */
  readonly defaultStage: WorldTimeStage;
  readonly timeStages: readonly WorldTimeStageSpec[];
  readonly weatherPresets: readonly (WorldWeatherPresetSpec & WorldWeatherEffect)[];
  readonly interiorLights?: readonly WorldNightLight[];
  readonly nightLights: readonly WorldNightLight[];
  readonly subterraneanLights?: readonly WorldNightLight[];
  /** Atmospheric perspective profile; omitted for rural/medieval worlds. */
  /** Default active dynamic point-light budget; omitted for default 8-light rural/medieval worlds. */
  readonly maxPointLights?: number;
  /** Smoke, sounds, residents and animals of the settlements; absent in an empty world. */
  readonly life?: WorldLifeState;
}

export interface WorldNavNode {
  readonly id: string;
  readonly kind: 'settlement' | 'bridge' | 'cave' | 'junction' | 'landmark' | 'zone';
  readonly position: readonly [number, number, number];
}

export interface WorldNavEdge {
  readonly from: string;
  readonly to: string;
  readonly cost: number;
  readonly kind: 'road' | 'bridge' | 'cave' | 'trail';
}

export interface WorldNavGraph {
  readonly nodes: readonly WorldNavNode[];
  readonly edges: readonly WorldNavEdge[];
}

export interface WorldCompiledZone {
  readonly name: string;
  readonly kind: string;
  readonly bounds: WorldZoneBounds;
  readonly danger: number;
  readonly safeZoneConflict?: string;
  readonly patrolRoutes: readonly (readonly (readonly [number, number, number])[])[];
  readonly unwalkablePatrolPoints: number;
  readonly spawnPoints: readonly (readonly [number, number, number])[];
  readonly encounter?: WorldEncounterSpec;
}

// Tuple indices are stored mask bytes. Keep wild at zero for uninitialized cells.
export const WORLD_LAND_USE_KINDS = [
  'wild',
  'village_yard',
  'village_plaza',
  'village_road',
  'building_footprint',
  'water',
] as const;

export type WorldLandUse = (typeof WORLD_LAND_USE_KINDS)[number];

export interface WorldLandUseMask {
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly cells: Uint8Array;
}

export interface WorldPlayableBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface WorldCameraSpawn {
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fovDeg: number;
  readonly minDistance: number;
  readonly maxDistance: number;
}

export interface WorldCavePortal {
  readonly id: string;
  readonly kind: 'entrance' | 'exit' | 'branch_exit';
  readonly position: readonly [number, number, number];
  readonly outwardDir: readonly [number, number];
  readonly radius: number;
  readonly height: number;
  readonly roadSurface?: WorldRoadSurface;
  readonly dockedSocketId?: string;
}

export interface WorldCaveChamber {
  readonly id: string;
  readonly center: readonly [number, number, number];
  readonly rx: number;
  readonly height: number;
  readonly rz: number;
  readonly skylight: number;
  readonly pillars: WorldChamberPillars;
  readonly waterLevel?: number;
}

export interface WorldCaveOpening {
  readonly position: readonly [number, number, number];
  readonly radius: number;
  readonly kind: 'portal' | 'skylight';
}

export interface WorldCaveSegment {
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly height: number;
  readonly floorY: number;
  readonly ceilingY: number;
  readonly profile: string;
  readonly breakBefore?: boolean;
  readonly branchId?: string;
  readonly roadSurface?: WorldRoadSurface;
  readonly waterLevel?: number;
}

export interface WorldCompiledCave {
  readonly name: string;
  readonly profile: string;
  readonly section: import('../../project/stdlib/records').RecordEntry<'cave_profile'>['value'];
  readonly lighting: WorldCaveLighting;
  readonly connectRoads: boolean;
  readonly entrance: readonly [number, number, number];
  readonly exit?: readonly [number, number, number];
  readonly direction: readonly [number, number];
  readonly radius: number;
  readonly height: number;
  readonly portals: readonly WorldCavePortal[];
  readonly chambers: readonly WorldCaveChamber[];
  readonly openings: readonly WorldCaveOpening[];
  readonly segments: readonly WorldCaveSegment[];
  readonly walkableCells: number;
}

export interface WorldStructureSubVolume {
  readonly id: string;
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface WorldStructureSubSocket {
  readonly id: string;
  readonly position: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
}

export interface WorldPlacementBasement {
  readonly alias: string;
  readonly center: readonly [number, number];
  readonly facingDeg: number;
  readonly halfExtents: readonly [number, number];
  readonly minY: number;
  readonly maxY: number;
}

export interface WorldSubterraneanSocket {
  readonly placementAlias: string;
  readonly id: string;
  readonly position: readonly [number, number, number];
  readonly outwardDir: readonly [number, number];
}

export interface WorldStructureDoorThreshold {
  readonly localBlock: readonly [number, number, number];
  readonly wall: CardinalFacing;
}

export interface WorldStructureInteriorProp {
  readonly roomId: string;
  readonly propId: string;
  readonly assetAlias: string;
  readonly at16: readonly [number, number, number];
  readonly facing: CardinalFacing;
}

export type WorldZ3BlockShape =
  'full' | 'stair' | 'slab' | 'wall' | 'fence' | typeof hangingEmissions.lantern;

export type RegisteredTile = string & { readonly registeredTile: unique symbol };

export type WorldZ3TileRole =
  | RegisteredTile
  | (typeof ROAD_TILE_ROLES)[keyof typeof ROAD_TILE_ROLES]
  | typeof hangingEmissions.lantern;

export type WorldZ3AssemblyKind =
  | 'foundation'
  | 'retaining_wall'
  | 'staircase'
  | 'quay'
  | 'plaza'
  | typeof gateAssembly
  | 'road_shoulder'
  | 'road_slope';

/** Canonical 1x1x1m Z³ integer world voxel block for civil architecture assemblies. */
export interface WorldZ3VoxelBlock {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly shape: WorldZ3BlockShape;
  readonly half?: 'bottom' | 'top';
  readonly tile: string;
  readonly facing: 0 | 90 | 180 | 270;
  readonly kind: WorldZ3AssemblyKind;
  readonly ownerId?: string;
}

export interface WorldZ3BlockColumn {
  readonly x: number;
  readonly z: number;
  readonly minY: number;
  readonly maxY: number;
  readonly kind: 'foundation' | 'terrace_wall' | 'retaining_shoulder' | 'bridge_pier';
  readonly ownerId?: string;
}

export interface WorldZ3VoxelStep {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly facing: CardinalFacing;
  readonly halfStep?: boolean;
  readonly ownerId?: string;
}

export interface WorldZ3CivilBlocks {
  readonly foundations: readonly WorldZ3BlockColumn[];
  readonly terraceWalls: readonly WorldZ3BlockColumn[];
  readonly stairs: readonly WorldZ3VoxelStep[];
  readonly roadShoulders: readonly WorldZ3BlockColumn[];
}

export type WorldSightlineCheck = {
  readonly from: readonly [number, number, number];
} & (
  | { readonly visible: true }
  | {
      readonly visible: false;
      readonly blocker: readonly [number, number, number];
      /** Null when the highest permitted elevation still leaves an obstruction. */
      readonly requiredElevationDelta: number | null;
    }
);

export interface WorldCompiledLandmark {
  readonly name: string;
  readonly kind: WorldLandmarkKind;
  readonly position: readonly [number, number, number];
  readonly peakY: number;
  readonly sightlines: readonly WorldSightlineCheck[];
}

export type FloraSpecies = Omit<RecordEntry<'flora'>['value'], 'card_width'> & {
  readonly width?: number;
  readonly weight: number;
  readonly cell: number;
  readonly upperCell?: number;
};
export type BiomeFloraProfile = Partial<
  Omit<RecordEntry<'flora_patch'>['value'], 'species' | 'density'>
> & { readonly density: number; readonly species: readonly FloraSpecies[] };
export interface WorldFloraProduct {
  readonly flora: {
    readonly cells: readonly string[];
    readonly habitats: Readonly<Record<string, readonly BiomeFloraProfile[]>>;
  };
  /** Optional compiled 64x64 native `.ashfox` ground flora sprites keyed by `FloraCellId`. */
  readonly floraSprites?: ReadonlyMap<FloraCellId, SpriteProduct>;
}

export type BoulevardSide = 'left' | 'right';

export const BOULEVARD_FURNITURE_KINDS = [
  'lamp',
  'bus_stop',
  'subway_exit',
  'bollard',
  'bench',
  'signal',
  'ped_signal',
  'guardrail',
  'planter',
] as const;
export type BoulevardFurnitureKind = (typeof BOULEVARD_FURNITURE_KINDS)[number];

export interface BoulevardTerrainInput {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly chunkSize: number;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly seaLevel: number;
}

export interface BoulevardGradeSample {
  readonly station: number;
  readonly y: number;
}

export interface BoulevardLane {
  readonly index: number;
  readonly side: BoulevardSide;
  readonly direction: 1 | -1;
  readonly innerOffset: number;
  readonly outerOffset: number;
  readonly centerOffset: number;
  readonly width: number;
  readonly polygon: readonly (readonly [number, number])[];
}

export interface BoulevardMedianSection {
  readonly kind: WorldBoulevardMedian;
  readonly width: number;
  readonly halfWidth: number;
  readonly polygon: readonly (readonly [number, number])[];
}

export interface BoulevardSidewalk {
  readonly side: BoulevardSide;
  readonly width: number;
  readonly curbHeightM: number;
  readonly curbOffset: number;
  readonly outerOffset: number;
  readonly curbLine: readonly [readonly [number, number], readonly [number, number]];
  readonly walkBand: readonly (readonly [number, number])[];
  readonly furnitureBand: readonly (readonly [number, number])[];
  readonly frontageLine: readonly [readonly [number, number], readonly [number, number]];
}

export interface BoulevardTreePit {
  readonly tree?: WorldCompiledPoi;
  readonly skipped?: string;
  readonly id: string;
  readonly side: BoulevardSide;
  readonly station: number;
  readonly offset: number;
  readonly position: readonly [number, number, number];
  readonly size: number;
}

export interface BoulevardFurnitureSlot {
  readonly id: string;
  readonly prop: WorldCompiledPoi;
  readonly kind: BoulevardFurnitureKind;
  readonly side: BoulevardSide | 'median';
  readonly station: number;
  readonly offset: number;
  readonly position: readonly [number, number, number];
  readonly halfLength: number;
  readonly halfWidth: number;
}

export interface BoulevardStopBar {
  readonly side: BoulevardSide;
  readonly station: number;
  readonly polygon: readonly (readonly [number, number])[];
}

export interface BoulevardCrossing {
  readonly station: number;
  readonly zebraWidth: number;
  readonly stopBarOffset: number;
  readonly zebraPolygon: readonly (readonly [number, number])[];
  readonly stopBars: readonly [BoulevardStopBar, BoulevardStopBar];
  readonly signalAnchors: readonly [
    readonly [number, number, number],
    readonly [number, number, number],
  ];
}

export interface BoulevardFrontage {
  readonly polylines: readonly [
    readonly [readonly [number, number], readonly [number, number]],
    readonly [readonly [number, number], readonly [number, number]],
  ];
  readonly depth: number;
}

export interface BoulevardLayout {
  readonly name: string;
  readonly from: readonly [number, number];
  readonly to: readonly [number, number];
  readonly length: number;
  readonly axis: readonly [number, number];
  readonly right: readonly [number, number];
  readonly laneCount: 6 | 8;
  readonly laneWidth: number;
  readonly medianWidth: number;
  readonly sidewalkWidth: number;
  readonly totalWidth: number;
  readonly gradeProfile: readonly BoulevardGradeSample[];
  readonly carriageways: readonly BoulevardLane[];
  readonly median: BoulevardMedianSection;
  readonly sidewalks: readonly [BoulevardSidewalk, BoulevardSidewalk];
  readonly crossings: readonly Omit<BoulevardCrossing, 'signalAnchors'>[];
  readonly frontage: BoulevardFrontage;
}

export interface BoulevardSection extends BoulevardLayout {
  readonly treePits: readonly BoulevardTreePit[];
  readonly furnitureSlots: readonly BoulevardFurnitureSlot[];
  readonly crossings: readonly BoulevardCrossing[];
}

export type Destination = 'water' | 'notices' | 'shopping' | 'rest' | 'morning' | 'midday';
export type PropSide = 'front' | 'left' | 'right' | 'back';

export interface ResidentPursuit {
  readonly groups: readonly Destination[];
  readonly activity: string;
  readonly dwellS: number;
  readonly sides: readonly PropSide[];
  readonly outward?: true;
}

export interface WorldLifeStop {
  /** Index into the loop's points. */
  readonly at: number;
  readonly activity: string;
  readonly facingDeg: number;
  readonly dwellS: number;
  /** World-space contact point on the bench seat, separate from the walkable stop. */
  readonly seat?: Vec3;
}

/** A closed walk: the last point is the first one again, and every step between is walkable. */
export interface WorldLifeLoop {
  readonly stages: readonly WorldTimeStage[];
  readonly points: readonly Vec3[];
  readonly stops: readonly WorldLifeStop[];
}

/** Someone who lives behind a real door; outside their loops' stages they are indoors. */
export interface WorldResident {
  readonly id: string;
  readonly settlement: string;
  readonly home: string;
  readonly trade: string;
  readonly carry: 'none' | 'night' | 'dusk';
  readonly speedMps: number;
  /** Showcase humanoid model this resident renders as. */
  readonly model: string;
  readonly loops: readonly WorldLifeLoop[];
}

export interface WorldAnimal {
  readonly id: string;
  readonly settlement: string;
  /** Building or farm plot whose ground the animal never leaves. */
  readonly yard: string;
  readonly species: string;
  readonly scale: number;
  readonly feed: string;
  readonly speedMps: number;
  readonly loops: readonly WorldLifeLoop[];
}

/** Birds circling above the rooftops of one settlement. */
export interface WorldBirdFlock {
  readonly model: string;
  readonly id: string;
  readonly settlement: string;
  readonly center: Vec3;
  readonly radius: number;
  readonly count: number;
  readonly stages: readonly WorldTimeStage[];
}

/** A voxel vehicle travelling smoothly along a modern urban arterial lane. */
export interface WorldVehicleLoop {
  readonly id: string;
  readonly settlement: string;
  readonly kind: string;
  readonly model: string;
  readonly color: number;
  readonly speedMps: number;
  /** Fraction of the full cycle, including stop-bar holds and the offscreen reset. */
  readonly phase?: number;
  readonly holds?: readonly { readonly at: number; readonly dwellS: number }[];
  readonly points: readonly Vec3[];
  readonly closed: boolean;
  readonly stages: readonly WorldTimeStage[];
}

export interface WorldLifeState {
  readonly ambientPresets?: WorldAmbientPresetMap;
  readonly ambientEmitters: readonly WorldAmbientEmitter[];
  readonly residents: readonly WorldResident[];
  /** Sorted unique residentModels the residents reference; each ships `npcs/<model>.*` sidecars. */
  readonly residentModels: readonly string[];
  readonly animals: readonly WorldAnimal[];
  readonly flocks: readonly WorldBirdFlock[];
  readonly vehicles?: readonly WorldVehicleLoop[];
}

export interface WorldHeightfield extends TerrainDimensions {
  readonly climateProfiles: TerrainProfiles['climates'];
  readonly primaryClimate: number;
  readonly biomeProfiles: BiomeProfiles;
  readonly roadBindings: RoadBindings;
  readonly chunksPerAxis: number;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly heightMin: number;
  readonly heightMax: number;
  readonly heights: Float32Array;
  readonly normals: Float32Array;
  readonly temperature: Float32Array;
  readonly moisture: Float32Array;
  readonly climates: Uint8Array;
  readonly biomes: Uint8Array;
  /** 4-channel normalized splatmap (R=rock cliff, G=snow, B=grass, A=sand). */
  readonly splatmap: Uint8Array;
  readonly roadMask: Float32Array;
  readonly roadTiles?: Record<
    number,
    { code: number; tile: string; verge?: 'curb' | 'drain' | 'none' }
  >;
  readonly roadSurface: Uint8Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly cavePortalMask: Uint8Array;
  readonly skylight: Float32Array;
}

export interface WorldLake {
  readonly id: string;
  readonly center: readonly [number, number];
  readonly radius: number;
  readonly waterLevel: number;
  readonly cellCount: number;
}

export interface WorldRiver {
  readonly id: string;
  readonly points: readonly (readonly [number, number, number])[];
  readonly maxFlow: number;
  readonly width: number;
}

export interface WorldWaterfall {
  readonly id: string;
  readonly riverId: string;
  readonly top: readonly [number, number, number];
  readonly bottom: readonly [number, number, number];
  readonly width: number;
  readonly drop: number;
  readonly direction: readonly [number, number];
  readonly subterranean?: boolean;
}

export interface WorldRoadCrossing {
  readonly id: string;
  readonly roadName: string;
  /** Crossed water body: a river id, a lake id, or `sea`. */
  readonly riverId: string;
  readonly position: readonly [number, number, number];
  readonly direction: readonly [number, number];
  readonly spanWidth: number;
  readonly bridged: boolean;
}

export interface WorldCompiledBridge {
  readonly name: string;
  readonly roadName: string;
  /** Deck centre; `position[1]` is the mid-span deck surface height. */
  readonly position: readonly [number, number, number];
  /** Deck surface heights where the deck meets the `-direction` and `+direction` banks. */
  readonly deckEnds: readonly [number, number];
  readonly direction: readonly [number, number];
  readonly span: number;
  readonly width: number;
  readonly profile: BridgeProfile;
  readonly auto?: boolean;
  readonly cardinalDeg?: 0 | 90 | 180 | 270;
  readonly deckY?: number;
  readonly widthBlocks?: number;
  readonly spanEndpoints?: readonly [readonly [number, number], readonly [number, number]];
  readonly pierCoords?: readonly (readonly [number, number])[];
  /** `bridge_<style>` kit design slices stamped along the planned span. */
  readonly kit?: readonly WorldKitStamp[];
}

/** A structure a world imports: its compiled id, declared block size, and evaluated StructureGrid. */
export type WorldStructureRef = {
  readonly distantProxy?: Silhouette;
  readonly facadeTrim?: readonly LocalTrim[];
  readonly id: string;
  readonly size: readonly [number, number, number];
  readonly building?: BuildingTraits;
  readonly subterraneanVolumes?: readonly WorldStructureSubVolume[];
  readonly subterraneanSockets?: readonly WorldStructureSubSocket[];
  readonly blockDescriptors?: readonly BlockDescriptor[];
  readonly doorThresholds?: readonly WorldStructureDoorThreshold[];
  readonly customPlacements?: readonly StructureCustomPlacement[];
  readonly interiorProps?: readonly WorldStructureInteriorProp[];
} & (
  | { readonly grid: StructureGrid; readonly emissiveAliases: EmissiveAliases }
  | { readonly grid?: never; readonly emissiveAliases?: never }
);

/** Resolved world structure imports keyed by import alias. */
export type WorldStructureCatalog = ReadonlyMap<string, WorldStructureRef>;
export type WorldPlacementFacing = 0 | 90 | 180 | 270;

export interface WorldPlacementFrame {
  /** Ground-relative structure frame, with its rotated XZ bounds aligned to voxel edges. */
  readonly position: readonly [number, number, number];
  readonly facingDeg: WorldPlacementFacing;
}

export interface WorldCompiledPlacement extends WorldPlacementFrame {
  readonly settlement: string;
  /** Compiled structure id the runtime instantiates. */
  readonly structure: string;
  readonly building?: BuildingTraits;
  readonly alias: string;
  /** Structure-local `[width, depth]` before applying `facingDeg`. */
  readonly footprint: readonly [number, number];
  readonly padElevation: number;
  readonly maxClearanceDelta: number;
  readonly doorThreshold?: readonly [number, number];
  readonly parcelId?: string;
  readonly subterraneanVolumes?: readonly WorldPlacementBasement[];
  readonly subterraneanSockets?: readonly WorldSubterraneanSocket[];
  /** Sealed tower stack (shaft repeats, crown, and shared podium frame) for `tower` entries. */
  readonly stack?: WorldPlacementStack;
}

export interface WorldCompiledPlinth {
  readonly alias: string;
  readonly center: readonly [number, number];
  readonly facingDeg: number;
  readonly footprint: readonly [number, number];
  readonly topY: number;
  readonly bottomY: number;
  readonly cornerBottoms: readonly [number, number, number, number];
  readonly hasBasement?: boolean;
  readonly basementFloorY?: number;
}

export type WorldStreetRank =
  'avenue' | 'ring' | 'secondary' | 'alley' | 'stepped_alley' | 'quay_walk';

export interface WorldCompiledLane {
  readonly id: string;
  readonly targetAlias?: string;
  readonly rank?: WorldStreetRank;
  readonly isStepped?: boolean;
  readonly width: number;
  readonly sidewalkWidthM?: number;
  readonly curbHeightM?: number;
  readonly points: readonly (readonly [number, number, number])[];
}

export interface WorldVillageProp {
  readonly ownerAlias?: string;
  readonly id: string;
  /** Ownership and purpose of a prop placed while dressing a farm plot. */
  readonly farmDressing?: {
    readonly plotId: string;
    readonly role: WorldCompiledFarmPlot['cropKind'] | 'boundary' | 'hedge';
  };
  readonly kind: string;
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
  /** Overhead span X stretch and `-X` to `+X` elevation delta (`riseY`). */
  readonly stretchX?: number;
  readonly riseY?: number;
  readonly emitsLight?: boolean;
}

export const fieldMask = 'farm';
export interface WorldVillageExclusionMask {
  readonly kind: 'parcel' | 'plaza' | 'lane' | 'garden' | 'wall' | typeof fieldMask;
  readonly center: readonly [number, number];
  readonly halfSize: readonly [number, number];
  readonly rotationDeg: number;
}

export type WorldParcelKind =
  'urban_row' | 'civic_lot' | 'citadel_lot' | 'harbor_lot' | 'rural_homestead' | 'farmland_plot';

export interface WorldCompiledParcel {
  readonly id: string;
  readonly streetId: string;
  readonly boundary: readonly (readonly [number, number])[];
  readonly center: readonly [number, number];
  readonly frontageEdge: readonly [readonly [number, number], readonly [number, number]];
  readonly streetFacingDeg: number;
  readonly width: number;
  readonly depth: number;
  readonly elevation: number;
  readonly districtName: string;
  readonly districtRole: WorldDistrictRole;
  readonly parcelKind: WorldParcelKind;
  readonly occupiedBy?: string;
}

/** Axis-aligned physics box in world metres, emitted with each intersecting chunk. */
export interface WorldBoxCollider {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly kind:
    | 'structure'
    | 'overhang'
    | 'boulder'
    | 'bridge'
    | 'trunk'
    | 'cave_floor'
    | 'cave_wall'
    | 'cave_ceiling'
    | 'portal_arch';
}

/** Why a lot stayed empty or an auto-placed building was refused a site. */
export type WorldSiteRejection =
  | 'district'
  | 'outside_radius'
  | 'terrain'
  | 'plaza'
  | 'street'
  | 'building'
  | 'lot'
  | 'anchor'
  | 'road_corridor'
  | 'settlement_keepout';

/** Requested against placed counts, so a lot or prop that failed to fit is never silent. */
export interface WorldVillagePlacementReport {
  readonly authoredRadius: number;
  /** Imported structures whose declared role lets them repeat as infill. */
  readonly infillCandidates: number;
  readonly vacantLots: readonly {
    readonly id: string;
    readonly reason: WorldSiteRejection;
  }[];
  readonly props: Readonly<Record<string, { readonly requested: number; readonly placed: number }>>;
}

interface WorldCompiledVillage {
  readonly theme?: SettlementTheme;
  readonly plan: WorldVillagePlan;
  readonly center: WorldVillageCenter;
  readonly dressing: WorldVillageDressing;
  readonly tier?: WorldSettlementTier;
  readonly fortified?: boolean;
  readonly palette?: WorldSettlementPalette;
  readonly vistaAxisDeg?: number;
  readonly vistaTarget?: readonly [number, number];
  readonly plazaCenter: readonly [number, number];
  readonly plazaRadius: number;
  readonly plazaElevation: number;
  readonly lanes: readonly WorldCompiledLane[];
  readonly plinths: readonly WorldCompiledPlinth[];
  readonly props: readonly WorldVillageProp[];
  readonly exclusionMasks: readonly WorldVillageExclusionMask[];
  readonly parcels?: readonly WorldCompiledParcel[];
  readonly retainingWalls?: readonly WorldCompiledRetainingWall[];
  readonly staircases?: readonly WorldCompiledStaircase[];
  readonly fortification?: WorldCompiledFortification;
  readonly quays?: readonly WorldCompiledQuay[];
  readonly farmPlots?: readonly WorldCompiledFarmPlot[];
  readonly colliders?: readonly WorldInfrastructureCollider[];
  readonly placementReport?: WorldVillagePlacementReport;
}

export type WindowTone = SettlementTheme['windowStyle']['upper'][number]['tone'] | 'unlit';
export type WindowStyle = Pick<SettlementTheme['windowStyle'], 'grid' | 'frame' | 'glass'> & {
  readonly ground: readonly WindowTone[];
  readonly upper: readonly WindowTone[];
};

export interface WorldCompiledSettlement extends SettlementSite {
  readonly boulevardIndex?: number;
  readonly windowStyle?: WindowStyle;
  readonly padElevation: number;
  readonly theme?: SettlementTheme;
  readonly gates?: readonly WorldGatePortal[];
  readonly placements: readonly WorldCompiledPlacement[];
  readonly village?: WorldCompiledVillage;
}

export interface WorldCompiledRoad {
  readonly name: string;
  readonly kind: 'road' | 'route';
  readonly routeKind?: WorldRouteKind;
  readonly surface: WorldRoadSurface;
  readonly width: number;
  readonly maxSlopeLimit: number;
  readonly actualMaxSlope: number;
  readonly points: readonly (readonly [number, number, number])[];
}

export interface WorldScatterInstance {
  readonly scatterName: string;
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly rotationY: number;
  readonly scale: number;
  readonly biome: WorldBiomeId;
}

export interface WorldProduct extends WorldFloraProduct {
  readonly curbProfile: {
    readonly height: number;
    readonly cells: Readonly<Record<number, number>>;
  };
  readonly growth: Growth;
  readonly stampKits: StampKits;
  readonly fixtures: FixtureCatalog;
  readonly kind: 'world';
  readonly id: string;
  readonly source: WorldSourceUnit;
  /** Resolved look: preset design plus the source's `look` overrides. */
  readonly look: ResolvedLook;
  readonly cameraViews: CameraViews;
  /** Resolved water bodies: kind×biome rules plus world and per-body `water` overrides. */
  readonly water: readonly ResolvedWater[];
  readonly heightfield: WorldHeightfield;
  readonly landUse: WorldLandUseMask;
  readonly lakes: readonly WorldLake[];
  readonly rivers: readonly WorldRiver[];
  readonly waterfalls: readonly WorldWaterfall[];
  readonly crossings: readonly WorldRoadCrossing[];
  readonly bridges: readonly WorldCompiledBridge[];
  readonly caves: readonly WorldCompiledCave[];
  readonly pois: readonly WorldCompiledPoi[];
  readonly landmarks: readonly WorldCompiledLandmark[];
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly boulevards: readonly BoulevardSection[];
  readonly scatters: readonly WorldScatterInstance[];
  readonly zones: readonly WorldCompiledZone[];
  readonly worldState: WorldLivingState;
  readonly surfaces: readonly import('../surface/surfaces').WorldSurface[];
  readonly ambience: WorldAmbienceWire;
  readonly navGraph: WorldNavGraph;
  readonly climateOrder: readonly WorldClimate[];
  /** Imported structure references indexed by compiled structure ID. */
  readonly structures?: Readonly<Record<string, WorldStructureRef>>;
  readonly trees?: WorldTreeCatalog;
  /** Imported natural block-prop families (boulders, fallen logs, shrubs/hedges). */
  readonly naturalProps?: WorldNaturalCatalog;
  /** Directory-compiled `.ashfox` models chosen for this world, keyed by concrete model ID. */
  readonly models?: ReadonlyMap<string, CompiledModel>;
  readonly civilBlocks?: readonly WorldZ3VoxelBlock[];
  readonly z3Civil?: WorldZ3CivilBlocks;
}

export const WATER_FLUSH_OFFSET = 0.88;
export const DRY_WATER_LEVEL = -1e6;

export const hasStandingWater = (rawLevel: number, quantizedTop: number): boolean =>
  rawLevel > quantizedTop + 0.05;

// Match the Float32 heightfield and the same tolerance for every exported water surface.
const snappedSurface = (raw: number, top: number): number =>
  Math.max(top, Math.ceil(raw - WATER_FLUSH_OFFSET - 1e-4)) + WATER_FLUSH_OFFSET;

export const oceanSurface = (seaLevel: number): number =>
  snappedSurface(Math.fround(seaLevel + WATER_FLUSH_OFFSET), Math.round(seaLevel));

export const floodFloorAt = (
  floodFloor: Float32Array | undefined,
  index: number,
  seaLevel: number,
): number => floodFloor?.[index] ?? oceanSurface(seaLevel);

/** Planning may assume sea coverage before raw water exists. Export uses only recorded water. */
export const waterSurface = (raw: number, height: number, seaFallback: number | null): number => {
  const top = Math.round(height);
  if (seaFallback !== null && height <= seaFallback) {
    if (raw <= seaFallback) return oceanSurface(seaFallback);
  } else if (!hasStandingWater(raw, top)) return DRY_WATER_LEVEL;
  return snappedSurface(raw, top);
};

export const TREE_SCALE_TIERS = Object.freeze({
  [streetZone]: Object.freeze({
    minHeightM: 6.2,
    maxHeightM: 7.5,
    minSpreadM: 3,
    maxSpreadM: 4,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 1,
    minClearanceM: 2.4,
    rootEmbedM: 0,
    pitWidthM: 1.4,
  }),
  courtyard: Object.freeze({
    minHeightM: 5,
    maxHeightM: 8,
    minSpreadM: 0,
    maxSpreadM: 6,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 1,
    minClearanceM: 2.2,
    rootEmbedM: 0,
  }),
  [forestTier]: Object.freeze({
    minHeightM: 9,
    maxHeightM: 26,
    minSpreadM: 3,
    maxSpreadM: 17,
    minTrunkSectionM2: 1,
    maxTrunkSectionM2: 13,
    minClearanceM: 0,
    rootEmbedM: 1,
  }),
});

export const orderedRecords = <R extends { file: string; id: string }>(
  scope: {
    module(
      file: string,
    ):
      | { readonly spans: ReadonlyMap<string, { readonly start: { readonly offset: number } }> }
      | undefined;
  },
  rows: readonly R[],
  standard: string,
) => {
  const position = (row: R) => scope.module(row.file)!.spans.get(row.id)!.start.offset;
  return [...rows].sort((a, b) =>
    a.file === b.file
      ? position(a) - position(b)
      : Number(b.file === standard) - Number(a.file === standard),
  );
};

const presetDependencies = {
  ambient: ['fixtures', 'dressing', 'trees', 'natural', 'flora', 'habitats'],
  ambience: ['fixtures', 'themes', 'habitats'],
  water: ['habitats'],
};

const spanOrigin = { offset: 0, line: 1, column: 1 };

export const ZERO_SPAN = { start: spanOrigin, end: spanOrigin };

export const presetScope = (
  kind: 'ambient' | 'ambience' | 'water',
  entry: string,
  read: (path: string) => string | undefined,
  input?: RecordScope | Iterable<string>,
) => {
  const specifier = standardSpecifier(read, kind);
  const modulePath = virtualLibraryLogicalPath(specifier);
  const source = read(modulePath);
  if (source === undefined)
    return failWorldImport(entry, ZERO_SPAN, 'workspace ' + kind + ' module', specifier);
  if (input && 'records' in input && (kind !== 'water' || input.module(modulePath)))
    return { scope: input, modulePath };
  const paths =
    input && !('records' in input)
      ? input
      : [modulePath, ...presetDependencies[kind].map((ns) => standardPath(read, ns))];
  try {
    const lookup = (path: string) => (path === modulePath ? source : read(path));
    const scope = createRecordScope(paths, lookup, kind === 'water' ? undefined : failWorld);
    return { scope, modulePath };
  } catch (error) {
    if (kind !== 'ambient' || !(error instanceof SourceFailureError)) throw error;
    const span = error.diagnostics[0]?.location?.span ?? ZERO_SPAN;
    return failWorld(modulePath, span, 'valid ambient module source', error.message);
  }
};
