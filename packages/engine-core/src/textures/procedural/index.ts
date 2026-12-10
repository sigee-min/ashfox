import { DEFAULT_ASHFOX_SETTINGS, type BlockTilePx } from '../../settings';
import type { ProceduralSurface, ProceduralTileFn } from './contract';
import {
  DIRT_RELIEF_DEPTH_M,
  GRASS_RELIEF_DEPTH_M,
  GRASS_SIDE_RELIEF_DEPTH_M,
  sampleBeachSand,
  sampleDirt,
  sampleDirtPath,
  sampleGrassTop,
  sampleGrassSide,
  sampleMoss,
  sampleSnowTop,
  sampleTerracotta,
  sampleTundraLichen,
} from './ground';
import { bakeProceduralSurface } from './noise';
import {
  samplePropBark,
  samplePropBarkPale,
  samplePropCloth,
  samplePropGlassGlow,
  samplePropLeafBroad,
  samplePropMetal,
  samplePropMossRock,
  samplePropSoil,
  samplePropStoneCut,
  samplePropThatch,
  samplePropWater,
  samplePropWoodPlank,
} from './props';
import {
  sampleAlpineCliff,
  sampleAlpineRock,
  sampleAsphaltRoad,
  sampleBridgeArch,
  sampleBridgeTimber,
  sampleCaveStone,
  sampleCobbleRoad,
  sampleConcreteSlab,
  sampleDarkBasalt,
  sampleRiverbedPebble,
  sampleVolcanicAsh,
} from './stone';
import {
  sampleAsphaltCrosswalk,
  sampleAsphaltLaneDashed,
  sampleCurbStone,
  sampleManholeCover,
  sampleSidewalkPaver,
  sampleStormDrainGrate,
  sampleTreeGrate,
} from './urban';

export type { ProceduralSurface };

interface ProceduralSpec {
  readonly reliefDepthM: number;
  readonly sample: ProceduralTileFn;
  readonly metallic: number;
  readonly region: string;
  readonly aoStrength?: number;
}

const TERRAIN_SPECS: Readonly<Record<string, ProceduralSpec>> = {
  grass_side: {
    reliefDepthM: GRASS_SIDE_RELIEF_DEPTH_M,
    sample: sampleGrassSide,
    metallic: 0,
    region: 'turf',
    aoStrength: 0.7,
  },
  grass_top: {
    reliefDepthM: GRASS_RELIEF_DEPTH_M,
    sample: sampleGrassTop,
    metallic: 0,
    region: 'turf',
    aoStrength: 0.7,
  },
  dirt: {
    reliefDepthM: DIRT_RELIEF_DEPTH_M,
    sample: sampleDirt,
    metallic: 0,
    region: 'soil',
    aoStrength: 0.85,
  },
  dirt_path: {
    reliefDepthM: 0.02,
    sample: sampleDirtPath,
    metallic: 0,
    region: 'path',
    aoStrength: 0.85,
  },
  beach_sand: {
    reliefDepthM: 0.02,
    sample: sampleBeachSand,
    metallic: 0,
    region: 'sand',
    aoStrength: 0.6,
  },
  terracotta: {
    reliefDepthM: 0.02,
    sample: sampleTerracotta,
    metallic: 0,
    region: 'terracotta',
    aoStrength: 0.9,
  },
  moss: { reliefDepthM: 0.01, sample: sampleMoss, metallic: 0, region: 'moss', aoStrength: 0.85 },
  tundra_lichen: {
    reliefDepthM: 0.01,
    sample: sampleTundraLichen,
    metallic: 0,
    region: 'lichen',
    aoStrength: 0.8,
  },
  snow_top: {
    reliefDepthM: 0.02,
    sample: sampleSnowTop,
    metallic: 0,
    region: 'snow',
    aoStrength: 0.55,
  },
  alpine_rock: {
    reliefDepthM: 0.05,
    sample: sampleAlpineRock,
    metallic: 0,
    region: 'rock',
    aoStrength: 1.0,
  },
  cobble_road: {
    reliefDepthM: 0.04,
    sample: sampleCobbleRoad,
    metallic: 0,
    region: 'cobble',
    aoStrength: 1.1,
  },
  asphalt_road: {
    reliefDepthM: 0.02,
    sample: sampleAsphaltRoad,
    metallic: 0,
    region: 'asphalt',
    aoStrength: 0.75,
  },
  asphalt_lane_dashed: {
    reliefDepthM: 0.02,
    sample: sampleAsphaltLaneDashed,
    metallic: 0,
    region: 'asphalt_lane',
    aoStrength: 0.75,
  },
  asphalt_crosswalk: {
    reliefDepthM: 0.02,
    sample: sampleAsphaltCrosswalk,
    metallic: 0,
    region: 'asphalt_crosswalk',
    aoStrength: 0.75,
  },
  concrete_slab: {
    reliefDepthM: 0.02,
    sample: sampleConcreteSlab,
    metallic: 0,
    region: 'concrete',
    aoStrength: 0.8,
  },
  sidewalk_paver: {
    reliefDepthM: 0.02,
    sample: sampleSidewalkPaver,
    metallic: 0,
    region: 'sidewalk',
    aoStrength: 0.85,
  },
  curb_stone: {
    reliefDepthM: 0.02,
    sample: sampleCurbStone,
    metallic: 0,
    region: 'curb',
    aoStrength: 0.9,
  },
  storm_drain_grate: {
    reliefDepthM: 0.02,
    sample: sampleStormDrainGrate,
    metallic: 0.55,
    region: 'storm_drain',
    aoStrength: 1.0,
  },
  manhole_cover: {
    reliefDepthM: 0.02,
    sample: sampleManholeCover,
    metallic: 0.6,
    region: 'manhole',
    aoStrength: 1.0,
  },
  tree_grate: {
    reliefDepthM: 0.02,
    sample: sampleTreeGrate,
    metallic: 0.45,
    region: 'tree_grate',
    aoStrength: 0.95,
  },
  bridge_arch: {
    reliefDepthM: 0.03,
    sample: sampleBridgeArch,
    metallic: 0,
    region: 'masonry',
    aoStrength: 1.05,
  },
  riverbed_pebble: {
    reliefDepthM: 0.03,
    sample: sampleRiverbedPebble,
    metallic: 0,
    region: 'pebble',
    aoStrength: 1.15,
  },
  volcanic_ash: {
    reliefDepthM: 0.02,
    sample: sampleVolcanicAsh,
    metallic: 0,
    region: 'ash',
    aoStrength: 0.95,
  },
  bridge_timber: {
    reliefDepthM: 0.015,
    sample: sampleBridgeTimber,
    metallic: 0,
    region: 'timber',
    aoStrength: 1.0,
  },
  alpine_cliff: {
    reliefDepthM: 0.05,
    sample: sampleAlpineCliff(0),
    metallic: 0,
    region: 'cliff',
    aoStrength: 1.05,
  },
  alpine_cliff_b: {
    reliefDepthM: 0.05,
    sample: sampleAlpineCliff(1),
    metallic: 0,
    region: 'cliff',
    aoStrength: 1.05,
  },
  alpine_cliff_c: {
    reliefDepthM: 0.05,
    sample: sampleAlpineCliff(2),
    metallic: 0,
    region: 'cliff',
    aoStrength: 1.05,
  },
  alpine_cliff_d: {
    reliefDepthM: 0.05,
    sample: sampleAlpineCliff(3),
    metallic: 0,
    region: 'cliff',
    aoStrength: 1.05,
  },
  dark_basalt: {
    reliefDepthM: 0.05,
    sample: sampleDarkBasalt(0),
    metallic: 0,
    region: 'basalt',
    aoStrength: 1.05,
  },
  dark_basalt_b: {
    reliefDepthM: 0.05,
    sample: sampleDarkBasalt(1),
    metallic: 0,
    region: 'basalt',
    aoStrength: 1.05,
  },
  dark_basalt_c: {
    reliefDepthM: 0.05,
    sample: sampleDarkBasalt(2),
    metallic: 0,
    region: 'basalt',
    aoStrength: 1.05,
  },
  dark_basalt_d: {
    reliefDepthM: 0.05,
    sample: sampleDarkBasalt(3),
    metallic: 0,
    region: 'basalt',
    aoStrength: 1.05,
  },
  cave_stone: {
    reliefDepthM: 0.05,
    sample: sampleCaveStone(0),
    metallic: 0,
    region: 'cave',
    aoStrength: 1.0,
  },
  cave_stone_b: {
    reliefDepthM: 0.05,
    sample: sampleCaveStone(1),
    metallic: 0,
    region: 'cave',
    aoStrength: 1.0,
  },
  cave_stone_c: {
    reliefDepthM: 0.05,
    sample: sampleCaveStone(2),
    metallic: 0,
    region: 'cave',
    aoStrength: 1.0,
  },
  cave_stone_d: {
    reliefDepthM: 0.05,
    sample: sampleCaveStone(3),
    metallic: 0,
    region: 'cave',
    aoStrength: 1.0,
  },
};

const PROP_SPECS: Readonly<Record<string, ProceduralSpec>> = {
  prop_bark: {
    reliefDepthM: 0.015,
    sample: samplePropBark,
    metallic: 0,
    region: 'prop_bark',
    aoStrength: 1.1,
  },
  prop_bark_pale: {
    reliefDepthM: 0.015,
    sample: samplePropBarkPale,
    metallic: 0,
    region: 'prop_bark_pale',
    aoStrength: 0.9,
  },
  prop_leaf_broad: {
    reliefDepthM: 0.01,
    sample: samplePropLeafBroad,
    metallic: 0,
    region: 'prop_leaf_broad',
    aoStrength: 1.0,
  },
  prop_moss_rock: {
    reliefDepthM: 0.05,
    sample: samplePropMossRock,
    metallic: 0,
    region: 'prop_moss_rock',
    aoStrength: 1.05,
  },
  prop_stone_cut: {
    reliefDepthM: 0.05,
    sample: samplePropStoneCut,
    metallic: 0,
    region: 'prop_stone_cut',
    aoStrength: 1.0,
  },
  prop_wood_plank: {
    reliefDepthM: 0.015,
    sample: samplePropWoodPlank,
    metallic: 0,
    region: 'prop_wood_plank',
    aoStrength: 1.0,
  },
  prop_thatch: {
    reliefDepthM: 0.025,
    sample: samplePropThatch,
    metallic: 0,
    region: 'prop_thatch',
    aoStrength: 1.0,
  },
  prop_cloth: {
    reliefDepthM: 0.025,
    sample: samplePropCloth,
    metallic: 0,
    region: 'prop_cloth',
    aoStrength: 0.75,
  },
  prop_metal: {
    reliefDepthM: 0.025,
    sample: samplePropMetal,
    metallic: 0.85,
    region: 'prop_metal',
    aoStrength: 0.9,
  },
  prop_glass_glow: {
    reliefDepthM: 0.025,
    sample: samplePropGlassGlow,
    metallic: 0.05,
    region: 'prop_glass_glow',
    aoStrength: 0.7,
  },
  prop_soil: {
    reliefDepthM: 0.025,
    sample: samplePropSoil,
    metallic: 0,
    region: 'prop_soil',
    aoStrength: 0.95,
  },
  prop_water: {
    reliefDepthM: 0.025,
    sample: samplePropWater,
    metallic: 0,
    region: 'prop_water',
    aoStrength: 0.4,
  },
};

/** Synthesizes one continuous mathematical PBR + Height + Cavity AO terrain surface. */
export const synthesizeProceduralTerrainTile = (
  tile: string,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
): ProceduralSurface => {
  const spec = TERRAIN_SPECS[tile];
  if (!spec) throw new Error(`Unknown procedural terrain tile: ${tile}`);
  return bakeProceduralSurface(
    size,
    spec.metallic,
    spec.region,
    spec.reliefDepthM,
    spec.sample,
    spec.aoStrength ?? 1,
  );
};

/** Synthesizes one continuous mathematical PBR + Height + Cavity AO prop role surface. */
export const synthesizeProceduralPropTile = (
  role: string,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
): ProceduralSurface => {
  const spec = PROP_SPECS[role];
  if (!spec) throw new Error(`Unknown procedural prop role: ${role}`);
  return bakeProceduralSurface(
    size,
    spec.metallic,
    spec.region,
    spec.reliefDepthM,
    spec.sample,
    spec.aoStrength ?? 1,
  );
};

export const proceduralReliefDepthM = (id: string): number =>
  (TERRAIN_SPECS[id] ?? PROP_SPECS[id])!.reliefDepthM;
