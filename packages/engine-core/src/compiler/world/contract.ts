import type {
  WorldBiomeId,
  WorldBridgeStyle,
  WorldClimate,
  WorldDistrictRole,
  WorldRoadSurface,
  WorldRouteKind,
  WorldSettlementPalette,
  WorldSettlementTier,
  WorldSourceUnit,
  WorldVillageCenter,
  WorldVillageDressing,
  WorldVillagePlan,
} from '../../project/world/contract';
import type { CompiledModel } from '../../model/compiled';
import type { StructureRole } from '../../project/structure/contract';
import type { SpriteProduct } from '../sprite/contract';
import type { StructureCustomPlacement, StructureGrid } from '../structure/contract';
import type { BlockDescriptor } from '../structure/tiles/blocks';
import type { WorldTreeCatalog } from './treeVariant';
import type { BoulevardSection } from './village/boulevard/contract';
import type {
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledZone,
  WorldLandUseMask,
  WorldLivingState,
  WorldNavGraph,
  WorldPlacementBasement,
  WorldStructureDoorThreshold,
  WorldStructureInteriorProp,
  WorldStructureSubSocket,
  WorldStructureSubVolume,
  WorldSubterraneanSocket,
  WorldZ3CivilBlocks,
  WorldZ3VoxelBlock,
} from './contractWorldEnv';

export type {
  WorldCameraSpawn,
  WorldCaveChamber,
  WorldCaveOpening,
  WorldCavePortal,
  WorldCaveSegment,
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledZone,
  WorldLandUse,
  WorldLandUseMask,
  WorldLivingState,
  WorldNavEdge,
  WorldNavGraph,
  WorldNavNode,
  WorldNightLight,
  WorldPlacementBasement,
  WorldPlayableBounds,
  WorldSightlineCheck,
  WorldStructureDoorThreshold,
  WorldStructureInteriorProp,
  WorldSubterraneanSocket,
  WorldTimeStageSpec,
  WorldWeatherPresetSpec,
  WorldZ3BlockColumn,
  WorldZ3CivilBlocks,
  WorldZ3TileRole,
  WorldZ3VoxelBlock,
  WorldZ3VoxelStep,
} from './contractWorldEnv';

export { WORLD_BIOME_IDS, type WorldBiomeId } from '../../project/world/contract';

export interface WorldHeightfield {
  readonly size: number;
  readonly chunkSize: number;
  readonly chunksPerAxis: number;
  readonly chunkQuads: number;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly seaLevel: number;
  readonly oceanFloor: number;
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
  readonly style: WorldBridgeStyle;
  readonly auto?: boolean;
  readonly cardinalDeg?: 0 | 90 | 180 | 270;
  readonly deckY?: number;
  readonly widthBlocks?: number;
  readonly spanEndpoints?: readonly [readonly [number, number], readonly [number, number]];
  readonly pierCoords?: readonly (readonly [number, number])[];
  readonly blocks?: readonly WorldZ3VoxelBlock[];
}

export interface WorldCompiledPoi {
  readonly name: string;
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
}

/** A structure a world imports: its compiled id, declared block size, and evaluated StructureGrid. */
export interface WorldStructureRef {
  readonly id: string;
  readonly size: readonly [number, number, number];
  /** Declared building role; an undeclared structure is placed only where authored. */
  readonly role?: StructureRole;
  readonly subterraneanVolumes?: readonly WorldStructureSubVolume[];
  readonly subterraneanSockets?: readonly WorldStructureSubSocket[];
  readonly grid?: StructureGrid;
  readonly blockDescriptors?: readonly BlockDescriptor[];
  readonly doorThresholds?: readonly WorldStructureDoorThreshold[];
  readonly customPlacements?: readonly StructureCustomPlacement[];
  readonly interiorProps?: readonly WorldStructureInteriorProp[];
}

/** Resolved world structure imports keyed by import alias. */
export type WorldStructureCatalog = ReadonlyMap<string, WorldStructureRef>;
export type WorldPlacementFacing = 0 | 90 | 180 | 270;

export interface WorldPlacementFrame {
  /** Ground-relative structure frame, with its rotated XZ bounds aligned to voxel edges. */
  readonly position: readonly [number, number, number];
  readonly facingDeg: WorldPlacementFacing;
}

/** One stacked tower module above a podium placement: compiled structure id and its lift. */
export interface WorldPlacementStackLevel {
  readonly structure: string;
  /** Height above the podium frame where this module's frame sits. */
  readonly yOffset: number;
}

export interface WorldCompiledPlacement extends WorldPlacementFrame {
  readonly settlement: string;
  /** Compiled structure id the runtime instantiates. */
  readonly structure: string;
  readonly role?: StructureRole;
  readonly alias: string;
  /** Structure-local `[width, depth]` before applying `facingDeg`. */
  readonly footprint: readonly [number, number];
  readonly padElevation: number;
  readonly maxClearanceDelta: number;
  readonly doorThreshold?: readonly [number, number];
  readonly parcelId?: string;
  readonly subterraneanVolumes?: readonly WorldPlacementBasement[];
  readonly subterraneanSockets?: readonly WorldSubterraneanSocket[];
  /** Tower shaft repeats and crown stacked on this podium, bottom to top (`tower` entries). */
  readonly stack?: readonly WorldPlacementStackLevel[];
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
  readonly id: string;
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

export interface WorldVillageExclusionMask {
  readonly kind: 'parcel' | 'plaza' | 'lane' | 'garden' | 'wall' | 'farm';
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
  readonly districtRole: WorldDistrictRole;
  readonly parcelKind: WorldParcelKind;
  readonly occupiedBy?: string;
}

export type CivilRegime = 'rural' | 'medieval_town' | 'castle_citadel' | 'modern_urban';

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
  readonly cropKind: 'grain' | 'greens' | 'orchard' | 'pasture';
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

/** Why a lot stayed empty or an auto-placed building was refused a site. */
export type WorldSiteRejection =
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
  readonly regime?: CivilRegime;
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

export interface WorldCompiledSettlement {
  readonly name: string;
  readonly at: readonly [number, number];
  readonly radius: number;
  readonly safeZone: number;
  readonly padElevation: number;
  readonly regime?: CivilRegime;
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

export const FLORA_CELL_IDS = [
  'short_grass',
  'tall_grass',
  'double_tall_grass_lower',
  'double_tall_grass_upper',
  'fern',
  'large_fern_lower',
  'large_fern_upper',
  'arid_scrub',
  'alpine_sedge',
  'cattail_reeds_lower',
  'cattail_reeds_upper',
  'poppy',
  'dandelion',
  'cornflower',
  'oxeye_daisy',
  'allium',
  'lilac_lower',
  'lilac_upper',
  'flowerbed_clover',
  'flowerbed_petals',
  'red_mushroom',
  'brown_mushroom',
] as const;

export type FloraCellId = (typeof FLORA_CELL_IDS)[number];
export interface WorldProduct {
  readonly kind: 'world';
  readonly id: string;
  readonly source: WorldSourceUnit;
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
  readonly navGraph: WorldNavGraph;
  readonly climateOrder: readonly WorldClimate[];
  /** Imported structure references indexed by compiled structure ID. */
  readonly structures?: Readonly<Record<string, WorldStructureRef>>;
  readonly trees?: WorldTreeCatalog;
  /** Directory-compiled `.ashfox` models available to this world by entry name. */
  readonly models?: ReadonlyMap<string, CompiledModel>;
  /** Optional compiled 64x64 native `.ashfox` ground flora sprites keyed by `FloraCellId`. */
  readonly floraSprites?: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly civilBlocks?: readonly WorldZ3VoxelBlock[];
  readonly z3Civil?: WorldZ3CivilBlocks;
}
