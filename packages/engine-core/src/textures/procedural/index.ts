import { DEFAULT_ASHFOX_SETTINGS, type BlockTilePx } from '../../settings';
import type { ProceduralSurface, ProceduralTileFn } from './contract';
import {
  sampleBeachSand,
  sampleDirt,
  sampleDirtPath,
  sampleGrassLip,
  sampleGrassTop,
  sampleMoss,
  sampleSnowLip,
  sampleSnowTop,
  sampleTerracotta,
  sampleTundraLichen,
} from './ground';
import { bakeProceduralSurface, makeRotatableSample } from './noise';
import {
  samplePropBark,
  samplePropBarkPale,
  samplePropBarkTop,
  samplePropCloth,
  samplePropGlassGlow,
  samplePropLeafBroad,
  samplePropLeafFrond,
  samplePropLeafNeedle,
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
  sampleBridgeArch,
  sampleBridgeTimber,
  sampleCaveStone,
  sampleCobbleRoad,
  sampleDarkBasalt,
  sampleRiverbedPebble,
  sampleVolcanicAsh,
} from './stone';

export type { ProceduralSurface };

interface ProceduralSpec {
  readonly sample: ProceduralTileFn;
  readonly metallic: number;
  readonly region: string;
  readonly aoStrength?: number;
  readonly rotatable?: boolean;
}

const TERRAIN_SPECS: Readonly<Record<string, ProceduralSpec>> = {
  grass_top: {
    sample: sampleGrassTop,
    metallic: 0,
    region: 'turf',
    aoStrength: 0.7,
    rotatable: true,
  },
  grass_lip: { sample: sampleGrassLip, metallic: 0, region: 'turf', aoStrength: 0.85 },
  dirt: { sample: sampleDirt, metallic: 0, region: 'soil', aoStrength: 0.85, rotatable: true },
  dirt_path: {
    sample: sampleDirtPath,
    metallic: 0,
    region: 'path',
    aoStrength: 0.85,
    rotatable: true,
  },
  beach_sand: {
    sample: sampleBeachSand,
    metallic: 0,
    region: 'sand',
    aoStrength: 0.6,
    rotatable: true,
  },
  terracotta: { sample: sampleTerracotta, metallic: 0, region: 'terracotta', aoStrength: 0.9 },
  moss: { sample: sampleMoss, metallic: 0, region: 'moss', aoStrength: 0.85, rotatable: true },
  tundra_lichen: {
    sample: sampleTundraLichen,
    metallic: 0,
    region: 'lichen',
    aoStrength: 0.8,
    rotatable: true,
  },
  snow_top: {
    sample: sampleSnowTop,
    metallic: 0,
    region: 'snow',
    aoStrength: 0.55,
    rotatable: true,
  },
  snow_lip: { sample: sampleSnowLip, metallic: 0, region: 'snow', aoStrength: 0.8 },
  alpine_rock: {
    sample: sampleAlpineRock,
    metallic: 0,
    region: 'rock',
    aoStrength: 1.0,
    rotatable: true,
  },
  cobble_road: {
    sample: sampleCobbleRoad,
    metallic: 0,
    region: 'cobble',
    aoStrength: 1.1,
    rotatable: true,
  },
  bridge_arch: { sample: sampleBridgeArch, metallic: 0, region: 'masonry', aoStrength: 1.05 },
  riverbed_pebble: {
    sample: sampleRiverbedPebble,
    metallic: 0,
    region: 'pebble',
    aoStrength: 1.15,
    rotatable: true,
  },
  volcanic_ash: {
    sample: sampleVolcanicAsh,
    metallic: 0,
    region: 'ash',
    aoStrength: 0.95,
    rotatable: true,
  },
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
  prop_bark_top: {
    sample: samplePropBarkTop,
    metallic: 0,
    region: 'prop_bark_top',
    aoStrength: 1.0,
  },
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
  prop_leaf_needle: {
    sample: samplePropLeafNeedle,
    metallic: 0,
    region: 'prop_leaf_needle',
    aoStrength: 1.0,
  },
  prop_leaf_frond: {
    sample: samplePropLeafFrond,
    metallic: 0,
    region: 'prop_leaf_frond',
    aoStrength: 0.95,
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
  const sample = spec.rotatable ? makeRotatableSample(spec.sample) : spec.sample;
  return bakeProceduralSurface(size, spec.metallic, spec.region, sample, spec.aoStrength ?? 1);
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
