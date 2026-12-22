import type { TerrainDimensions, SettlementSite } from '../../../../library/sdk/language/world';
import type { LocalTrim } from './facade';
import type { Silhouette } from './silhouette';
import type { BiomeProfiles } from './biomeProfiles';
export type BridgeProfile =
  import('../../project/stdlib/records').RecordEntry<'bridge_profile'>['value'];
import type { CameraViews } from '../camera/views';
import type { WorldAmbienceWire } from '../../../../../packages/library/sdk/spec/ambience';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import type { ResolvedWater } from '../../../../../packages/library/sdk/spec/worldManifest';
import type {
  WorldBiomeId,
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
import type { FixtureCatalog } from './village/propCatalog';
import type { CompiledModel } from '../../model/compiled';
import type { BuildingTraits } from '../structure/tiles';
import type {
  EmissiveAliases,
  StructureCustomPlacement,
  StructureGrid,
} from '../structure/contract';
import type { BlockDescriptor } from '../structure/tiles';
import type { WorldTreeCatalog } from './treeVariant';
import type { WorldNaturalCatalog } from './naturalCatalog';
import type { BoulevardSection } from './village/boulevard/contract';
import type { WorldFloraProduct } from './flora/contract';
import type {
  WorldCompiledPoi,
  WorldCompiledFarmPlot,
  WorldCompiledFortification,
  WorldCompiledQuay,
  WorldCompiledRetainingWall,
  WorldCompiledStaircase,
  WorldGatePortal,
  WorldInfrastructureCollider,
  WorldKitStamp,
} from './contractCivil';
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

export { type WorldBiomeId } from '../../project/world/contract';

export interface WorldHeightfield extends TerrainDimensions {
  readonly climateProfiles: import('./biomeProfiles').TerrainProfiles['climates'];
  readonly primaryClimate: number;
  readonly biomeProfiles: BiomeProfiles;
  readonly roadBindings: import('./biomeProfiles').RoadBindings;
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

export type { WorldCompiledPoi } from './contractCivil';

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

export type { SettlementTheme } from '../../project/program/syntax/schemas';
import type { SettlementTheme } from '../../project/program/syntax/schemas';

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
  readonly retainingThreshold?: number;
  readonly staircases?: readonly WorldCompiledStaircase[];
  readonly fortification?: WorldCompiledFortification;
  readonly quays?: readonly WorldCompiledQuay[];
  readonly farmPlots?: readonly WorldCompiledFarmPlot[];
  readonly colliders?: readonly WorldInfrastructureCollider[];
  readonly placementReport?: WorldVillagePlacementReport;
}

export type { SettlementSite } from '../../../../library/sdk/language/world';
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

export type WorldRoadLaneUse = 'walk' | 'drive' | 'cycle' | 'rail' | 'median' | 'verge';
export type WorldRoadEdgeKind = 'none' | 'curb' | 'shoulder' | 'gutter';

export interface WorldRoadLane {
  readonly use: WorldRoadLaneUse;
  readonly width: number;
  readonly offset: number;
  readonly surface: string;
}

export interface WorldRoadEdge {
  readonly kind: WorldRoadEdgeKind;
  readonly height: number;
  readonly surface: string | undefined;
}

export interface WorldRoadProfile {
  readonly ref?: string;
  readonly surfaceClass: WorldRoadSurface;
  readonly customCore: boolean;
  readonly code: number;
  readonly width: number;
  readonly wear: number;
  readonly lanes: readonly WorldRoadLane[];
  readonly edge: WorldRoadEdge;
}

export interface WorldCompiledRoad {
  readonly name: string;
  readonly kind: 'road' | 'route';
  readonly routeKind?: WorldRouteKind;
  readonly surface: WorldRoadSurface;
  readonly profile?: WorldRoadProfile;
  readonly width: number;
  readonly maxSlopeLimit: number;
  readonly actualMaxSlope: number;
  readonly points: readonly (readonly [number, number, number])[];
  readonly retainingWalls?: readonly WorldCompiledRetainingWall[];
}

export interface WorldScatterInstance {
  readonly scatterName: string;
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly rotationY: number;
  readonly scale: number;
  readonly biome: WorldBiomeId;
}

export type BorderEdgeClass = 'hard' | 'worn' | 'curb' | 'none';

export interface StreetSectionPiece {
  readonly pts: readonly number[];
  readonly tile: string;
  readonly curbH: number;
  readonly edge: BorderEdgeClass;
  readonly riserMask?: number;
}

export interface StreetSectionRecord {
  readonly pieces: readonly StreetSectionPiece[];
}

export interface WorldProduct extends WorldFloraProduct {
  readonly streetSections: Readonly<Record<number, StreetSectionRecord>>;
  readonly growth: import('./growth').Growth;
  readonly stampKits: import('./stampKits').StampKits;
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
