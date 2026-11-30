import type {
  WorldBridgeStyle,
  WorldCaveKind,
  WorldClimate,
  WorldRoadSurface,
  WorldRouteKind,
  WorldSourceUnit,
  WorldZoneSlot,
} from '../../project/world/contract';

export const WORLD_BIOME_IDS = [
  'ocean_floor',
  'beach_sand',
  'temperate_grass',
  'temperate_forest',
  'alpine_rock',
  'snow_peak',
  'tundra',
  'desert_sand',
  'savanna',
  'tropical_rainforest',
  'volcanic_basalt',
  'riverbed',
] as const;

export type WorldBiomeId = (typeof WORLD_BIOME_IDS)[number];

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
  readonly riverId: string;
  readonly position: readonly [number, number, number];
  readonly direction: readonly [number, number];
  readonly spanWidth: number;
  readonly bridged: boolean;
}

export interface WorldCompiledBridge {
  readonly name: string;
  readonly roadName: string;
  readonly position: readonly [number, number, number];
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

export interface WorldCompiledPlacement {
  readonly settlement: string;
  readonly structure: string;
  readonly alias: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly footprint: readonly [number, number];
  readonly padElevation: number;
  readonly maxClearanceDelta: number;
}

export interface WorldCompiledSettlement {
  readonly name: string;
  readonly at: readonly [number, number];
  readonly radius: number;
  readonly safeZone: number;
  readonly padElevation: number;
  readonly placements: readonly WorldCompiledPlacement[];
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

export interface WorldProduct {
  readonly kind: 'world';
  readonly id: string;
  readonly source: WorldSourceUnit;
  readonly heightfield: WorldHeightfield;
  readonly lakes: readonly WorldLake[];
  readonly rivers: readonly WorldRiver[];
  readonly waterfalls: readonly WorldWaterfall[];
  readonly crossings: readonly WorldRoadCrossing[];
  readonly bridges: readonly WorldCompiledBridge[];
  readonly caves: readonly WorldCompiledCave[];
  readonly pois: readonly WorldCompiledPoi[];
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly scatters: readonly WorldScatterInstance[];
  readonly zones: readonly WorldZoneSlot[];
  readonly climateOrder: readonly WorldClimate[];
}
