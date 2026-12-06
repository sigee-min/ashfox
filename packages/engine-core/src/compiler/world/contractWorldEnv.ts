import type {
  WorldCaveLighting,
  WorldCaveProfile,
  WorldChamberPillars,
  WorldClimate,
  WorldEncounterSpec,
  WorldRoadSurface,
  WorldZoneBounds,
} from '../../project/world/contract';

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
  readonly sourceKind: 'building' | 'poi' | 'landmark' | 'cave';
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
  readonly subterraneanLights?: readonly WorldNightLight[];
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
  readonly profile: WorldCaveProfile;
  readonly breakBefore?: boolean;
  readonly branchId?: string;
  readonly roadSurface?: WorldRoadSurface;
  readonly waterLevel?: number;
}

export interface WorldCompiledCave {
  readonly name: string;
  readonly profile: WorldCaveProfile;
  readonly lighting: WorldCaveLighting;
  readonly connectRoads: boolean;
  readonly waterLevel?: number;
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
