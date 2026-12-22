// Stable byte identities shared by road declarations, graded cells and terrain export.
const earth = [172, 158, 138] as const;
const asphalt = [68, 72, 78] as const;
const concrete = [184, 186, 190] as const;

export const ROAD_TILE_ROLES = {
  cobble: 'cobble_road',
  path: 'dirt_path',
  soil: 'dirt',
  pebble: 'riverbed_pebble',
  asphalt: 'asphalt_road',
  slab: 'concrete_slab',
  terracotta: 'terracotta',
} as const;

type TileRole = keyof typeof ROAD_TILE_ROLES | 'arch' | 'sand';
export interface RoadSurfaceDeclaration {
  readonly id: number;
  readonly profile: 'trail' | 'paved' | 'modern';
  readonly mapColor: readonly [number, number, number];
  readonly coreMin: number;
  readonly edgeMin: number;
  readonly coreTile: TileRole;
  readonly edgeTile: TileRole;
  readonly tunnelTile?: TileRole;
  /** Default curb/edge band width in metres (0 = uncurbed shoulder/verge). */
  readonly curbWidthM: number;
  /** Scale factor converting corridor width to verge band width. */
  readonly vergeScale: number;
  /** Scale factor converting corridor width to embankment blend width. */
  readonly embankmentScale: number;
  /** Built-in surface id used for curb bands when no explicit edge surface is authored. */
  readonly curbSurface: 'concrete' | 'stone' | 'cobble' | 'dirt';
  /** Built-in surface id used for outer embankment bands. */
  readonly vergeSurface: 'concrete' | 'stone' | 'cobble' | 'dirt';
}

/** Named, validated metric defaults governing curb reveal, drainage, shoulder, and corner returns. */
export const STREET_SECTION_METRICS = {
  defaultCurbHeightM: 0.18,
  drainEndMarginM: 3.0,
  drainInletHalfLenM: 0.45,
  drainSlopeEps: 0.002,
  shoulderDefaultM: 0.85,
  cornerReturnAlleyM: 1.0,
  cornerReturnLaneM: 1.5,
  cornerReturnAvenueM: 2.5,
  cornerReturnRoadM: 3.0,
  cornerReturnMinM: 0.25,
  curbMinIsolatedSpanM: 2.0,
} as const;

export const ROAD_SURFACES = {
  cobble: {
    id: 0,
    mapColor: earth,
    profile: 'paved',
    coreMin: 0.52,
    coreTile: 'cobble',
    edgeMin: 0.36,
    edgeTile: 'cobble',
    curbWidthM: 1.08,
    vergeScale: 0.28,
    embankmentScale: 0.55,
    curbSurface: 'cobble',
    vergeSurface: 'cobble',
  },
  dirt: {
    id: 1,
    mapColor: earth,
    profile: 'trail',
    coreMin: 0.6,
    coreTile: 'path',
    edgeMin: 0.36,
    edgeTile: 'soil',
    curbWidthM: 0,
    vergeScale: 0.28,
    embankmentScale: 0.38,
    curbSurface: 'dirt',
    vergeSurface: 'dirt',
  },
  stone: {
    id: 2,
    mapColor: earth,
    profile: 'paved',
    coreMin: 0.52,
    coreTile: 'arch',
    edgeMin: 0.36,
    edgeTile: 'arch',
    curbWidthM: 1.08,
    vergeScale: 0.28,
    embankmentScale: 0.55,
    curbSurface: 'stone',
    vergeSurface: 'stone',
  },
  gravel: {
    id: 3,
    mapColor: earth,
    profile: 'trail',
    coreMin: 0.6,
    coreTile: 'pebble',
    edgeMin: 0.36,
    edgeTile: 'path',
    curbWidthM: 0,
    vergeScale: 0.28,
    embankmentScale: 0.38,
    curbSurface: 'dirt',
    vergeSurface: 'dirt',
  },
  sand: {
    id: 4,
    mapColor: earth,
    profile: 'trail',
    coreMin: 0.6,
    coreTile: 'sand',
    tunnelTile: 'path',
    edgeMin: 0.36,
    edgeTile: 'path',
    curbWidthM: 0,
    vergeScale: 0.28,
    embankmentScale: 0.38,
    curbSurface: 'dirt',
    vergeSurface: 'dirt',
  },
  asphalt: {
    id: 5,
    mapColor: asphalt,
    profile: 'modern',
    coreMin: 0.72,
    coreTile: 'asphalt',
    edgeMin: 0.42,
    edgeTile: 'slab',
    curbWidthM: 1.4,
    vergeScale: 0.3,
    embankmentScale: 0.55,
    curbSurface: 'concrete',
    vergeSurface: 'concrete',
  },
  concrete: {
    id: 6,
    mapColor: concrete,
    profile: 'modern',
    coreMin: 0.42,
    coreTile: 'slab',
    edgeMin: 0.42,
    edgeTile: 'slab',
    curbWidthM: 1.4,
    vergeScale: 0.3,
    embankmentScale: 0.55,
    curbSurface: 'concrete',
    vergeSurface: 'concrete',
  },
  clay: {
    id: 20,
    mapColor: [178, 105, 78],
    profile: 'trail',
    coreMin: 0.6,
    coreTile: 'terracotta',
    edgeMin: 0.36,
    edgeTile: 'soil',
    curbWidthM: 0,
    vergeScale: 0.28,
    embankmentScale: 0.38,
    curbSurface: 'dirt',
    vergeSurface: 'dirt',
  },
} as const satisfies Record<string, RoadSurfaceDeclaration>;

export type WorldRoadSurface = keyof typeof ROAD_SURFACES;
export const WORLD_ROAD_SURFACES: readonly WorldRoadSurface[] = Object.keys(
  ROAD_SURFACES,
) as WorldRoadSurface[];

export const ROAD_MARKINGS = {
  asphaltLaneDashed: {
    id: 7,
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_lane_dashed',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
  },
  asphaltCrosswalk: {
    id: 8,
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_crosswalk',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
  },
  sidewalkPaver: {
    id: 9,
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'sidewalk_paver',
    edgeMin: 0.36,
    edgeTile: 'sidewalk_paver',
  },
  curbStone: {
    id: 10,
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'curb_stone',
    edgeMin: 0.36,
    edgeTile: 'curb_stone',
  },
  stormDrainGrate: {
    id: 11,
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'storm_drain_grate',
    edgeMin: 0.36,
    edgeTile: 'curb_stone',
  },
  manholeCover: {
    id: 12,
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'manhole_cover',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
  },
  treeGrate: {
    id: 13,
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'tree_grate',
    edgeMin: 0.36,
    edgeTile: 'sidewalk_paver',
  },
  asphaltLaneDashedX: {
    id: 14,
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_lane_dashed',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
    topRot90: true,
  },
  asphaltCrosswalkX: {
    id: 15,
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_crosswalk',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
    topRot90: true,
  },
  laneSolid: {
    id: 16,
    mapColor: earth,
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_lane_dashed',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
  },
  stopBar: {
    id: 17,
    mapColor: earth,
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_crosswalk',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
  },
  medianCurb: {
    id: 18,
    mapColor: earth,
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'curb_stone',
    edgeMin: 0.36,
    edgeTile: 'curb_stone',
  },
  medianPlanted: {
    id: 19,
    mapColor: earth,
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'grass_top',
    edgeMin: 0.36,
    edgeTile: 'dirt',
  },
} as const satisfies Record<
  string,
  {
    readonly id: number;
    readonly base: WorldRoadSurface;
    readonly coreTile: string;
    readonly edgeTile: string;
    readonly coreMin: number;
    readonly edgeMin: number;
    readonly topRot90?: true;
    readonly mapColor?: readonly [number, number, number];
  }
>;
