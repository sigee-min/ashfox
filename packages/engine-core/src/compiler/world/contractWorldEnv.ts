import { gateAssembly } from '../../../../library/sdk/language/world';
import { hangingEmissions } from '../../../../library/sdk/language/interior';
import type {
  WorldLightFixture,
  WorldLightEnclosure,
} from '../../../../library/sdk/spec/lightFixtures';
import type { WorldWeatherEffect } from '../../../../library/sdk/spec/ambient';
import type { WorldPrecipKind } from '../../../../library/sdk/spec/wetness';
import type { ROAD_TILE_ROLES } from '../../../../library/sdk/spec/roadSurfaces';
import type { WorldStagePolicy } from '../../../../../packages/library/sdk/spec/timeStages';
import type { WorldTimeStage } from '../../../../../packages/library/sdk/spec/worldManifest';
import type { CardinalFacing } from '../../project/structure/contract';
import type {
  WorldCaveLighting,
  WorldChamberPillars,
  WorldClimate,
  WorldLandmarkKind,
  WorldRoadSurface,
} from '../../project/world/contract';
import type { WorldEncounterSpec, WorldZoneBounds } from '../../project/world/zone/contract';
import type { WorldLifeState } from './village/lifeTypes';

export type { WorldLightFixture, WorldLightEnclosure };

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
  | 'stone_brick'
  | 'mossy_stone_bricks'
  | 'moss'
  | 'bridge_timber'
  | 'spruce_timber'
  | 'spruce_planks'
  | 'oak_planks'
  | 'alpine_cliff'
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
