import { DEFAULT_ASHFOX_SETTINGS, type BlockTilePx } from '../../settings';
import type { ProceduralSurface, ProceduralTileFn } from './contract';
import {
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
  readonly sample: ProceduralTileFn;
  readonly metallic: number;
  readonly region: string;
  readonly aoStrength?: number;
}

const TERRAIN_SPECS: Readonly<Record<string, ProceduralSpec>> = {
  grass_side: { sample: sampleGrassSide, metallic: 0, region: 'turf', aoStrength: 0.7 },
  grass_top: { sample: sampleGrassTop, metallic: 0, region: 'turf', aoStrength: 0.7 },
  dirt: { sample: sampleDirt, metallic: 0, region: 'soil', aoStrength: 0.85 },
  dirt_path: { sample: sampleDirtPath, metallic: 0, region: 'path', aoStrength: 0.85 },
  beach_sand: { sample: sampleBeachSand, metallic: 0, region: 'sand', aoStrength: 0.6 },
  terracotta: { sample: sampleTerracotta, metallic: 0, region: 'terracotta', aoStrength: 0.9 },
  moss: { sample: sampleMoss, metallic: 0, region: 'moss', aoStrength: 0.85 },
  tundra_lichen: { sample: sampleTundraLichen, metallic: 0, region: 'lichen', aoStrength: 0.8 },
  snow_top: { sample: sampleSnowTop, metallic: 0, region: 'snow', aoStrength: 0.55 },
  alpine_rock: { sample: sampleAlpineRock, metallic: 0, region: 'rock', aoStrength: 1.0 },
  cobble_road: { sample: sampleCobbleRoad, metallic: 0, region: 'cobble', aoStrength: 1.1 },
  asphalt_road: { sample: sampleAsphaltRoad, metallic: 0, region: 'asphalt', aoStrength: 0.75 },
  asphalt_lane_dashed: {
    sample: sampleAsphaltLaneDashed,
    metallic: 0,
    region: 'asphalt_lane',
    aoStrength: 0.75,
  },
  asphalt_crosswalk: {
    sample: sampleAsphaltCrosswalk,
    metallic: 0,
    region: 'asphalt_crosswalk',
    aoStrength: 0.75,
  },
  concrete_slab: { sample: sampleConcreteSlab, metallic: 0, region: 'concrete', aoStrength: 0.8 },
  sidewalk_paver: {
    sample: sampleSidewalkPaver,
    metallic: 0,
    region: 'sidewalk',
    aoStrength: 0.85,
  },
  curb_stone: { sample: sampleCurbStone, metallic: 0, region: 'curb', aoStrength: 0.9 },
  storm_drain_grate: {
    sample: sampleStormDrainGrate,
    metallic: 0.55,
    region: 'storm_drain',
    aoStrength: 1.0,
  },
  manhole_cover: { sample: sampleManholeCover, metallic: 0.6, region: 'manhole', aoStrength: 1.0 },
  tree_grate: { sample: sampleTreeGrate, metallic: 0.45, region: 'tree_grate', aoStrength: 0.95 },
  bridge_arch: { sample: sampleBridgeArch, metallic: 0, region: 'masonry', aoStrength: 1.05 },
  riverbed_pebble: {
    sample: sampleRiverbedPebble,
    metallic: 0,
    region: 'pebble',
    aoStrength: 1.15,
  },
  volcanic_ash: { sample: sampleVolcanicAsh, metallic: 0, region: 'ash', aoStrength: 0.95 },
  bridge_timber: { sample: sampleBridgeTimber, metallic: 0, region: 'timber', aoStrength: 1.0 },
  alpine_cliff: { sample: sampleAlpineCliff(0), metallic: 0, region: 'cliff', aoStrength: 1.05 },
  alpine_cliff_b: { sample: sampleAlpineCliff(1), metallic: 0, region: 'cliff', aoStrength: 1.05 },
  alpine_cliff_c: { sample: sampleAlpineCliff(2), metallic: 0, region: 'cliff', aoStrength: 1.05 },
  alpine_cliff_d: { sample: sampleAlpineCliff(3), metallic: 0, region: 'cliff', aoStrength: 1.05 },
  dark_basalt: { sample: sampleDarkBasalt(0), metallic: 0, region: 'basalt', aoStrength: 1.05 },
  dark_basalt_b: { sample: sampleDarkBasalt(1), metallic: 0, region: 'basalt', aoStrength: 1.05 },
  dark_basalt_c: { sample: sampleDarkBasalt(2), metallic: 0, region: 'basalt', aoStrength: 1.05 },
  dark_basalt_d: { sample: sampleDarkBasalt(3), metallic: 0, region: 'basalt', aoStrength: 1.05 },
  cave_stone: { sample: sampleCaveStone(0), metallic: 0, region: 'cave', aoStrength: 1.0 },
  cave_stone_b: { sample: sampleCaveStone(1), metallic: 0, region: 'cave', aoStrength: 1.0 },
  cave_stone_c: { sample: sampleCaveStone(2), metallic: 0, region: 'cave', aoStrength: 1.0 },
  cave_stone_d: { sample: sampleCaveStone(3), metallic: 0, region: 'cave', aoStrength: 1.0 },
};

const PROP_SPECS: Readonly<Record<string, ProceduralSpec>> = {
  prop_bark: { sample: samplePropBark, metallic: 0, region: 'prop_bark', aoStrength: 1.1 },
  prop_bark_pale: {
    sample: samplePropBarkPale,
    metallic: 0,
    region: 'prop_bark_pale',
    aoStrength: 0.9,
  },
  prop_leaf_broad: {
    sample: samplePropLeafBroad,
    metallic: 0,
    region: 'prop_leaf_broad',
    aoStrength: 1.0,
  },
  prop_moss_rock: {
    sample: samplePropMossRock,
    metallic: 0,
    region: 'prop_moss_rock',
    aoStrength: 1.05,
  },
  prop_stone_cut: {
    sample: samplePropStoneCut,
    metallic: 0,
    region: 'prop_stone_cut',
    aoStrength: 1.0,
  },
  prop_wood_plank: {
    sample: samplePropWoodPlank,
    metallic: 0,
    region: 'prop_wood_plank',
    aoStrength: 1.0,
  },
  prop_thatch: { sample: samplePropThatch, metallic: 0, region: 'prop_thatch', aoStrength: 1.0 },
  prop_cloth: { sample: samplePropCloth, metallic: 0, region: 'prop_cloth', aoStrength: 0.75 },
  prop_metal: { sample: samplePropMetal, metallic: 0.85, region: 'prop_metal', aoStrength: 0.9 },
  prop_glass_glow: {
    sample: samplePropGlassGlow,
    metallic: 0.05,
    region: 'prop_glass_glow',
    aoStrength: 0.7,
  },
  prop_soil: { sample: samplePropSoil, metallic: 0, region: 'prop_soil', aoStrength: 0.95 },
  prop_water: { sample: samplePropWater, metallic: 0, region: 'prop_water', aoStrength: 0.4 },
};

/** Synthesizes one continuous mathematical PBR + Height + Cavity AO terrain surface. */
export const synthesizeProceduralTerrainTile = (
  tile: string,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
): ProceduralSurface => {
  const spec = TERRAIN_SPECS[tile];
  if (!spec) throw new Error(`Unknown procedural terrain tile: ${tile}`);
  return bakeProceduralSurface(size, spec.metallic, spec.region, spec.sample, spec.aoStrength ?? 1);
};

/** Synthesizes one continuous mathematical PBR + Height + Cavity AO prop role surface. */
export const synthesizeProceduralPropTile = (
  role: string,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
): ProceduralSurface => {
  const spec = PROP_SPECS[role];
  if (!spec) throw new Error(`Unknown procedural prop role: ${role}`);
  return bakeProceduralSurface(size, spec.metallic, spec.region, spec.sample, spec.aoStrength ?? 1);
};
