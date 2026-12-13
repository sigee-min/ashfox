import { ARCH_TILE, SAND_TILE } from './contractWorldEnv';
import type { WorldRoadSurface } from '../../project/world/contract';
import type { WorldZ3TileRole } from './contract';

interface Surface {
  readonly id: number;
  readonly profile: 'modern' | 'trail' | 'paved';
  readonly coreMin: number;
  readonly coreTile: WorldZ3TileRole;
  readonly edgeMin: number;
  readonly edgeTile: WorldZ3TileRole;
}

export const ROAD_SURFACES = {
  cobble: {
    id: 0,
    profile: 'paved',
    coreMin: 0.52,
    coreTile: 'cobble_road',
    edgeMin: 0.36,
    edgeTile: ARCH_TILE,
  },
  dirt: {
    id: 1,
    profile: 'trail',
    coreMin: 0.6,
    coreTile: 'dirt_path',
    edgeMin: 0.36,
    edgeTile: 'dirt',
  },
  stone: {
    id: 2,
    profile: 'paved',
    coreMin: 0.52,
    coreTile: ARCH_TILE,
    edgeMin: 0.36,
    edgeTile: ARCH_TILE,
  },
  gravel: {
    id: 3,
    profile: 'trail',
    coreMin: 0.6,
    coreTile: 'riverbed_pebble',
    edgeMin: 0.36,
    edgeTile: 'dirt_path',
  },
  sand: {
    id: 4,
    profile: 'trail',
    coreMin: 0.6,
    coreTile: SAND_TILE,
    edgeMin: 0.36,
    edgeTile: 'dirt_path',
  },
  asphalt: {
    id: 5,
    profile: 'modern',
    coreMin: 0.72,
    coreTile: 'asphalt_road',
    edgeMin: 0.42,
    edgeTile: 'concrete_slab',
  },
  concrete: {
    id: 6,
    profile: 'modern',
    coreMin: 0.42,
    coreTile: 'concrete_slab',
    edgeMin: 0.42,
    edgeTile: 'concrete_slab',
  },
} as const satisfies Record<WorldRoadSurface, Surface>;

export const surfaceIndexOf = (surface: WorldRoadSurface): number => ROAD_SURFACES[surface].id;

export const URBAN_ROAD_SURFACE_CODES = {
  asphaltLaneDashed: 7,
  asphaltCrosswalk: 8,
  sidewalkPaver: 9,
  curbStone: 10,
  stormDrainGrate: 11,
  manholeCover: 12,
  treeGrate: 13,
  asphaltLaneDashedX: 14,
  asphaltCrosswalkX: 15,
  laneSolid: 16,
  stopBar: 17,
  medianCurb: 18,
  medianPlanted: 19,
} as const;

const urban = {
  asphaltLaneDashed: {
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_lane_dashed',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
  },
  asphaltCrosswalk: {
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_crosswalk',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
  },
  sidewalkPaver: {
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'sidewalk_paver',
    edgeMin: 0.36,
    edgeTile: 'sidewalk_paver',
  },
  curbStone: {
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'curb_stone',
    edgeMin: 0.36,
    edgeTile: 'curb_stone',
  },
  stormDrainGrate: {
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'storm_drain_grate',
    edgeMin: 0.36,
    edgeTile: 'curb_stone',
  },
  manholeCover: {
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'manhole_cover',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
  },
  treeGrate: {
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'tree_grate',
    edgeMin: 0.36,
    edgeTile: 'sidewalk_paver',
  },
  asphaltLaneDashedX: {
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_lane_dashed',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
    topRot90: true,
  },
  asphaltCrosswalkX: {
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_crosswalk',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
    topRot90: true,
  },
  laneSolid: {
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_lane_dashed',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
  },
  stopBar: {
    base: 'asphalt',
    coreMin: 0.72,
    coreTile: 'asphalt_crosswalk',
    edgeMin: 0.42,
    edgeTile: 'asphalt_road',
  },
  medianCurb: {
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'curb_stone',
    edgeMin: 0.36,
    edgeTile: 'curb_stone',
  },
  medianPlanted: {
    base: 'concrete',
    coreMin: 0.42,
    coreTile: 'grass_top',
    edgeMin: 0.36,
    edgeTile: 'dirt',
  },
} as const satisfies Record<
  keyof typeof URBAN_ROAD_SURFACE_CODES,
  {
    readonly base: 'asphalt' | 'concrete';
    readonly coreTile: string;
    readonly edgeTile: string;
    readonly coreMin: number;
    readonly edgeMin: number;
    readonly topRot90?: true;
  }
>;

type SlopeTile = (typeof ROAD_SURFACES)[keyof typeof ROAD_SURFACES]['coreTile' | 'edgeTile'];
type Authored = Surface & { readonly coreTile: SlopeTile; readonly edgeTile: SlopeTile };
type Paint = (typeof urban)[keyof typeof urban];
type CrossSection = (Authored | Paint) & { readonly topRot90?: true };
interface CompiledSurface {
  readonly name: string;
  readonly slope: Surface;
  readonly section: CrossSection;
  readonly mapColor: 'asphalt' | 'concrete' | 'default';
}

/** Reject collisions and truncation before any code reaches the byte grid. */
export const createSurfaceLookup = (
  authored: Readonly<Record<string, Authored>> & Pick<typeof ROAD_SURFACES, 'asphalt' | 'concrete'>,
) => {
  const byId: CompiledSurface[] = [];
  const add = (id: number, value: CompiledSurface) => {
    if (!Number.isInteger(id) || id < 0 || id > 255 || byId[id])
      throw new RangeError(`Invalid or duplicate road surface ID ${id}`);
    byId[id] = value;
  };
  for (const [name, surface] of Object.entries(authored)) {
    add(surface.id, {
      name,
      slope: surface,
      section: surface,
      mapColor: name === 'asphalt' || name === 'concrete' ? name : 'default',
    });
  }
  for (const name of Object.keys(urban) as (keyof typeof urban)[]) {
    const section = urban[name];
    const mapColor =
      name === 'laneSolid' ||
      name === 'stopBar' ||
      name === 'medianCurb' ||
      name === 'medianPlanted'
        ? 'default'
        : section.base;
    add(URBAN_ROAD_SURFACE_CODES[name], {
      name,
      section,
      slope: authored[section.base],
      mapColor,
    });
  }
  return (id: number) => {
    const value = byId[id];
    if (!value) throw new RangeError(`Unknown road surface ID ${id}`);
    return value;
  };
};
export const roadSurfaceAt = createSurfaceLookup(ROAD_SURFACES);
export const resolveRoadSlopeTile = (id: number, mask: number): WorldZ3TileRole => {
  const slope = roadSurfaceAt(id).slope;
  return mask >= slope.coreMin ? slope.coreTile : slope.edgeTile;
};
