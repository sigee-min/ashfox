import type {
  WorldBiomeId,
  WorldBridgeStyle,
  WorldCaveKind,
  WorldClimate,
  WorldDistrictRole,
  WorldEncounterSpec,
  WorldLandmarkKind,
  WorldRoadSurface,
  WorldRouteKind,
  WorldSettlementPalette,
  WorldSettlementTier,
  WorldSourceUnit,
  WorldVillageCenter,
  WorldVillageDressing,
  WorldVillagePlan,
  WorldZoneBounds,
} from '../../project/world/contract';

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
}

export interface WorldCaveSegment {
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly floorY: number;
  readonly ceilingY: number;
  readonly breakBefore?: boolean;
}

export interface WorldCompiledCave {
  readonly name: string;
  readonly kind: WorldCaveKind;
  readonly entrance: readonly [number, number, number];
  readonly direction: readonly [number, number];
  readonly radius: number;
  readonly segments: readonly WorldCaveSegment[];
  readonly walkableCells: number;
}

export interface WorldCompiledPoi {
  readonly name: string;
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
}

/** A structure a world imports: its compiled id and declared block size (1 block = 1 m). */
interface WorldStructureRef {
  readonly id: string;
  readonly size: readonly [number, number, number];
}

/** Resolved world structure imports keyed by import alias. */
export type WorldStructureCatalog = ReadonlyMap<string, WorldStructureRef>;

export interface WorldCompiledPlacement {
  readonly settlement: string;
  /** Compiled structure id the runtime instantiates. */
  readonly structure: string;
  readonly alias: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  /** Structure-local `[width, depth]` from the compiled structure size, rotated by `facingDeg`. */
  readonly footprint: readonly [number, number];
  readonly padElevation: number;
  readonly maxClearanceDelta: number;
  readonly doorThreshold?: readonly [number, number];
}

export interface WorldCompiledPlinth {
  readonly alias: string;
  readonly center: readonly [number, number];
  readonly facingDeg: number;
  readonly footprint: readonly [number, number];
  readonly topY: number;
  readonly bottomY: number;
  readonly cornerBottoms: readonly [number, number, number, number];
}

export type WorldStreetRank =
  'avenue' | 'ring' | 'secondary' | 'alley' | 'stepped_alley' | 'quay_walk';

export interface WorldCompiledLane {
  readonly id: string;
  readonly targetAlias?: string;
  readonly rank?: WorldStreetRank;
  readonly isStepped?: boolean;
  readonly width: number;
  readonly points: readonly (readonly [number, number, number])[];
}

export interface WorldVillageProp {
  readonly id: string;
  readonly kind: string;
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
  readonly emitsLight?: boolean;
}

export interface WorldVillageExclusionMask {
  readonly kind: 'parcel' | 'plaza' | 'lane' | 'garden' | 'wall' | 'farm';
  readonly center: readonly [number, number];
  readonly halfSize: readonly [number, number];
  readonly rotationDeg: number;
}

export type WorldParcelKind =
  | 'urban_row'
  | 'civic_lot'
  | 'citadel_lot'
  | 'harbor_lot'
  | 'rural_homestead'
  | 'farmland_plot'
  | 'courtyard';

export interface WorldCompiledParcel {
  readonly id: string;
  readonly blockId: string;
  readonly boundary: readonly (readonly [number, number])[];
  readonly center: readonly [number, number];
  readonly frontageEdge: readonly [readonly [number, number], readonly [number, number]];
  readonly streetFacingDeg: number;
  readonly width: number;
  readonly depth: number;
  readonly elevation: number;
  readonly districtRole: WorldDistrictRole;
  readonly parcelKind: WorldParcelKind;
  readonly tierHint: number;
  readonly occupiedBy?: string;
}

export type WorldSynthArchetype =
  'rowhouse_gable' | 'rowhouse_hip' | 'civic_keep' | 'rural_homestead';

export interface WorldCompiledSynthBuilding {
  readonly id: string;
  readonly parcelId: string;
  readonly archetype: WorldSynthArchetype;
  readonly districtRole: WorldDistrictRole;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly footprint: readonly [number, number];
  readonly heightM: number;
  readonly floors: number;
  readonly baseY: number;
  readonly bottomY: number;
  readonly roofPitch: number;
  readonly jettyDepth: number;
  readonly wallTint: readonly [number, number, number];
  readonly roofTint: readonly [number, number, number];
  readonly hasDormer: boolean;
  readonly hasChimney: boolean;
  readonly hasAwning: boolean;
  readonly hasGableStep: boolean;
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

export interface WorldBoxCollider {
  readonly id: string;
  readonly kind:
    'building' | 'wall' | 'tower' | 'gate_pier' | 'gate_lintel' | 'retaining_wall' | 'quay';
  readonly center: readonly [number, number, number];
  readonly halfExtents: readonly [number, number, number];
  readonly yawDeg: number;
}

interface WorldCompiledVillage {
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
  readonly synthBuildings?: readonly WorldCompiledSynthBuilding[];
  readonly retainingWalls?: readonly WorldCompiledRetainingWall[];
  readonly staircases?: readonly WorldCompiledStaircase[];
  readonly fortification?: WorldCompiledFortification;
  readonly quays?: readonly WorldCompiledQuay[];
  readonly farmPlots?: readonly WorldCompiledFarmPlot[];
  readonly colliders?: readonly WorldBoxCollider[];
}

export interface WorldCompiledSettlement {
  readonly name: string;
  readonly at: readonly [number, number];
  readonly radius: number;
  readonly safeZone: number;
  readonly padElevation: number;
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

export interface WorldSightlineCheck {
  readonly from: readonly [number, number, number];
  readonly visible: boolean;
  readonly blocker?: readonly [number, number, number];
  readonly requiredElevationDelta?: number;
}

export interface WorldCompiledLandmark {
  readonly name: string;
  readonly kind: WorldLandmarkKind;
  readonly position: readonly [number, number, number];
  readonly peakY: number;
  readonly sightlines: readonly WorldSightlineCheck[];
}

export interface WorldTimeStageSpec {
  readonly stage: 'dawn' | 'noon' | 'golden_hour' | 'night';
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly skyColor: string;
  readonly horizonColor: string;
  readonly fogColor: string;
  readonly fogDensity: number;
  readonly ambientRgb: readonly [number, number, number];
}

export interface WorldWeatherPresetSpec {
  readonly preset: 'clear' | 'rain' | 'snowstorm' | 'ashfall';
  readonly climates: readonly WorldClimate[];
  readonly fogMultiplier: number;
  readonly windSpeed: number;
  readonly precipIntensity: number;
}

export interface WorldNightLight {
  readonly id: string;
  readonly sourceKind: 'building' | 'poi' | 'landmark';
  readonly position: readonly [number, number, number];
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
}

export interface WorldLivingState {
  /** Time stage the authored atmosphere anchors; runtimes start here. */
  readonly defaultStage: WorldTimeStageSpec['stage'];
  readonly timeStages: readonly WorldTimeStageSpec[];
  readonly weatherPresets: readonly WorldWeatherPresetSpec[];
  readonly nightLights: readonly WorldNightLight[];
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

export type WorldLandUse =
  'wild' | 'village_yard' | 'village_plaza' | 'village_road' | 'building_footprint' | 'water';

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

export interface WorldProduct {
  readonly kind: 'world';
  readonly id: string;
  readonly source: WorldSourceUnit;
  readonly heightfield: WorldHeightfield;
  readonly landUse?: WorldLandUseMask;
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
  readonly scatters: readonly WorldScatterInstance[];
  readonly zones: readonly WorldCompiledZone[];
  readonly worldState: WorldLivingState;
  readonly navGraph: WorldNavGraph;
  readonly climateOrder: readonly WorldClimate[];
}
