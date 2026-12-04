import type { Vec3 } from '../../../model/identity';
import { linearChannelToSrgb, srgbChannelToLinear } from '../../../textures/colorSpace';
import { rasterizeCanonicalTexture } from '../../../textures/textureRecipe/raster';
import type { NormalPatternKind } from '../../../textures/normalMap';
import type { PlayableCollider } from '../contract';
import { PAINTED_TILE_IDS, paintTileRects } from './tiles';

export type StructureMaterialClass =
  | 'metal'
  | 'brushed_metal'
  | 'anodized_metal'
  | 'corrugated_steel'
  | 'architectural_concrete'
  | 'emissive_glass'
  | 'glass'
  | 'polished_stone'
  | 'wood'
  | 'plaster'
  | 'stone';

export type SurfaceMaterial = PlayableCollider['material'];

/** Closed per-tile semantics: PBR class, normal pattern and physical surface material. */
interface TileSemantics {
  readonly pbr: StructureMaterialClass;
  readonly normal: NormalPatternKind;
  readonly material: SurfaceMaterial;
}

type Row = readonly [StructureMaterialClass, NormalPatternKind, SurfaceMaterial];

const ROWS: Readonly<Record<string, Row>> = {
  stone: ['stone', 'none', 'stone'],
  smooth_stone: ['polished_stone', 'none', 'stone'],
  cobblestone: ['stone', 'brick', 'stone'],
  mossy_cobblestone: ['stone', 'brick', 'stone'],
  stone_bricks: ['stone', 'brick', 'stone'],
  mossy_stone_bricks: ['stone', 'brick', 'stone'],
  chiseled_stone_bricks: ['polished_stone', 'brick', 'stone'],
  deepslate_bricks: ['stone', 'brick', 'stone'],
  deepslate_tiles: ['polished_stone', 'tile', 'stone'],
  slate_shingles: ['polished_stone', 'tile', 'stone'],
  polished_andesite: ['polished_stone', 'tile', 'stone'],
  weathered_stone: ['stone', 'brick', 'stone'],
  tuff: ['stone', 'none', 'stone'],
  bricks: ['stone', 'brick', 'stone'],
  red_nether_bricks: ['stone', 'brick', 'stone'],
  purpur: ['stone', 'brick', 'stone'],
  terracotta: ['plaster', 'none', 'stone'],
  red_terracotta: ['plaster', 'none', 'stone'],
  plaster_white: ['plaster', 'none', 'stone'],
  plaster_cream: ['plaster', 'none', 'stone'],
  sand: ['stone', 'none', 'stone'],
  gravel: ['stone', 'none', 'stone'],
  light_gray_concrete: ['architectural_concrete', 'none', 'stone'],
  gray_concrete: ['architectural_concrete', 'none', 'stone'],
  black_concrete: ['architectural_concrete', 'none', 'stone'],
  white_concrete: ['architectural_concrete', 'none', 'stone'],
  cyan_concrete: ['architectural_concrete', 'none', 'stone'],
  concrete_coping: ['architectural_concrete', 'none', 'stone'],
  smooth_quartz: ['architectural_concrete', 'none', 'stone'],
  oak_planks: ['wood', 'plank', 'wood'],
  spruce_planks: ['wood', 'plank', 'wood'],
  dark_oak_planks: ['wood', 'plank', 'wood'],
  birch_planks: ['wood', 'plank', 'wood'],
  cherry_planks: ['wood', 'plank', 'wood'],
  oak_log_side: ['wood', 'plank', 'wood'],
  spruce_log_side: ['wood', 'plank', 'wood'],
  dark_oak_log_side: ['wood', 'plank', 'wood'],
  oak_log_top: ['wood', 'plank', 'wood'],
  spruce_log_top: ['wood', 'plank', 'wood'],
  dark_oak_log_top: ['wood', 'plank', 'wood'],
  timber_trim: ['wood', 'plank', 'wood'],
  bookshelf: ['wood', 'plank', 'wood'],
  crafting_side: ['wood', 'none', 'wood'],
  crafting_top: ['wood', 'none', 'wood'],
  barrel_side: ['wood', 'none', 'wood'],
  ladder: ['wood', 'none', 'wood'],
  chest: ['wood', 'seam', 'wood'],
  oak_door: ['wood', 'seam', 'wood'],
  spruce_door: ['wood', 'seam', 'wood'],
  oak_trapdoor: ['wood', 'seam', 'wood'],
  spruce_trapdoor: ['wood', 'seam', 'wood'],
  bed_red: ['stone', 'none', 'wood'],
  bed_blue: ['stone', 'none', 'wood'],
  carpet_red: ['stone', 'none', 'stone'],
  carpet_blue: ['stone', 'none', 'stone'],
  carpet_moss: ['stone', 'none', 'stone'],
  flower_pot: ['stone', 'none', 'stone'],
  flower_box: ['stone', 'none', 'stone'],
  furnace_front: ['stone', 'none', 'stone'],
  furnace_lit: ['stone', 'none', 'stone'],
  hearth_ember: ['stone', 'none', 'stone'],
  campfire: ['stone', 'none', 'stone'],
  torch: ['stone', 'none', 'stone'],
  dirt: ['stone', 'none', 'foliage'],
  grass_top: ['stone', 'none', 'foliage'],
  grass_side: ['stone', 'none', 'foliage'],
  hay_side: ['stone', 'none', 'foliage'],
  leaves: ['stone', 'none', 'foliage'],
  iron_block: ['brushed_metal', 'seam', 'metal'],
  gold_block: ['brushed_metal', 'seam', 'metal'],
  iron_door: ['brushed_metal', 'seam', 'metal'],
  scifi_rib: ['brushed_metal', 'seam', 'metal'],
  brushed_metal: ['brushed_metal', 'none', 'metal'],
  anodized_mullion: ['anodized_metal', 'seam', 'metal'],
  anodized_metal: ['anodized_metal', 'seam', 'metal'],
  iron_bars: ['anodized_metal', 'none', 'metal'],
  copper_block: ['metal', 'seam', 'metal'],
  oxidized_copper: ['metal', 'none', 'metal'],
  exposed_copper: ['corrugated_steel', 'none', 'metal'],
  weathered_copper: ['corrugated_steel', 'none', 'metal'],
  iron_flue: ['corrugated_steel', 'none', 'metal'],
  riveted_iron: ['corrugated_steel', 'none', 'metal'],
  rusted_iron: ['corrugated_steel', 'none', 'metal'],
  corrugated_steel: ['corrugated_steel', 'none', 'metal'],
  glass: ['glass', 'none', 'glass'],
  stained_glass: ['emissive_glass', 'none', 'glass'],
  emissive_glass: ['emissive_glass', 'none', 'glass'],
  window_glow: ['emissive_glass', 'none', 'glass'],
  glowstone: ['emissive_glass', 'none', 'stone'],
  lantern: ['emissive_glass', 'none', 'metal'],
  soul_lantern: ['emissive_glass', 'none', 'metal'],
  scifi_led_cyan: ['emissive_glass', 'none', 'metal'],
  scifi_led_amber: ['emissive_glass', 'none', 'metal'],
};

const SEMANTICS = new Map<string, TileSemantics>(
  Object.entries(ROWS).map(([id, [pbr, normal, material]]) => [
    id,
    Object.freeze({ pbr, normal, material }),
  ]),
);

/** Every structure tile id with both semantics and a painter. */
export const knownTileIds = (): readonly string[] =>
  [...SEMANTICS.keys()].filter((id) => PAINTED_TILE_IDS.has(id));

export const isKnownTile = (tileId: string): boolean =>
  SEMANTICS.has(tileId) && PAINTED_TILE_IDS.has(tileId);

/** The single authority for tile semantics; unknown tiles are a compiler invariant violation. */
export const tileSemantics = (tileId: string): TileSemantics => {
  const hit = SEMANTICS.get(tileId);
  if (!hit) throw new Error(`Structure tile "${tileId}" has no semantics entry.`);
  return hit;
};

const ALBEDO_CACHE = new Map<string, Vec3 | null>();

const TILE_PX = 16;

/**
 * The one per-tile albedo: the tile rasterized exactly as the atlas paints it (density 1,
 * the structure seed, variant 0, later rects over earlier ones), averaged over its covered
 * texels in linear RGB the way GPU minification does, returned as sRGB [0..1].
 * Null when the tile has no opaque texel. Consumers convert space, never re-average.
 */
export const tileMeanSrgb = (tileId: string, seed: number): Vec3 | null => {
  const key = `${tileId}|${seed}`;
  if (ALBEDO_CACHE.has(key)) return ALBEDO_CACHE.get(key)!;
  tileSemantics(tileId);
  const raster = rasterizeCanonicalTexture(TILE_PX, TILE_PX, {
    background: '#000000',
    backgroundAlpha: 0,
    alphaMasks: [],
    canvasDetails: paintTileRects(tileId, 1, seed, 0).map((r, i) => ({
      id: `albedo_${i}`,
      color: r.color,
      alpha: r.alpha,
      x: r.x,
      y: r.y,
      width: r.w,
      height: r.h,
    })),
  });
  const bytes = raster.rgba;
  let [lr, lg, lb, w] = [0, 0, 0, 0];
  for (let i = 0; i < TILE_PX * TILE_PX * 4; i += 4) {
    if (bytes.at(i + 3) === 0) continue;
    lr += srgbChannelToLinear(bytes.at(i)! / 255);
    lg += srgbChannelToLinear(bytes.at(i + 1)! / 255);
    lb += srgbChannelToLinear(bytes.at(i + 2)! / 255);
    w += 1;
  }
  const out: Vec3 | null =
    w > 0
      ? [
          linearChannelToSrgb(lr / w),
          linearChannelToSrgb(lg / w),
          linearChannelToSrgb(lb / w),
        ]
      : null;
  ALBEDO_CACHE.set(key, out);
  return out;
};
