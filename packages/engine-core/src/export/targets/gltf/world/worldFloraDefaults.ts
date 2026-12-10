import type { DirectoryFile } from '../../../../project/directory/contract';
import type { SpriteSourceUnit } from '../../../../project/sprite/source';
import { virtualLibraryLogicalPath } from '../../../../project/stdlib/resolve';
import { compileDirectorySprite } from '../../../../compiler/directory/sprite';
import type { SpriteProduct } from '../../../../compiler/sprite/contract';
import { FLORA_CELL_IDS, type FloraCellId } from '../../../../compiler/world/flora/contract';

const FLORA_STD_MODULE_PATH = virtualLibraryLogicalPath('std/sprite/tile/flora');

const FLORA_STD_MODULE_SOURCE = `ashfox 1
module flora {
  export material biome_leaf { ramp { mode = auto; base = #c8d6be; preset = organic; } }
  export material biome_leaf_tip { ramp { mode = auto; base = #e4eedc; preset = organic; } }
  export material arid_twig { ramp { mode = auto; base = #9c7a52; preset = warm; } }
  export material reed_stem { ramp { mode = auto; base = #528e3c; preset = organic; } }
  export material cattail_head { ramp { mode = auto; base = #6e4022; preset = warm; } }
  export material flower_stem { ramp { mode = auto; base = #4c8a38; preset = organic; } }
  export material poppy_petal { ramp { mode = auto; base = #d82c26; preset = vivid; } }
  export material poppy_core { ramp { mode = auto; base = #26181a; preset = cool; } }
  export material dandelion_gold { ramp { mode = auto; base = #f2c428; preset = vivid; } }
  export material cornflower_blue { ramp { mode = auto; base = #4270e6; preset = vivid; } }
  export material cornflower_core { ramp { mode = auto; base = #1f2e64; preset = cool; } }
  export material daisy_white { ramp { mode = auto; base = #eef2ee; preset = cool; } }
  export material daisy_gold { ramp { mode = auto; base = #ebb82a; preset = warm; } }
  export material allium_violet { ramp { mode = auto; base = #a86ee0; preset = vivid; } }
  export material lilac_bloom { ramp { mode = auto; base = #c87ed2; preset = vivid; } }
  export material clover_leaf { ramp { mode = auto; base = #5a9c42; preset = organic; } }
  export material petal_pink { ramp { mode = auto; base = #e68cb4; preset = vivid; } }
  export material petal_cream { ramp { mode = auto; base = #f6f0d8; preset = warm; } }
  export material mushroom_stem { ramp { mode = auto; base = #dfd2bc; preset = warm; } }
  export material red_cap { ramp { mode = auto; base = #d42e26; preset = vivid; } }
  export material cap_spot { ramp { mode = auto; base = #f6f2e8; preset = warm; } }
  export material brown_cap { ramp { mode = auto; base = #8e6444; preset = warm; } }
}
`;

const wrapSprite = (id: FloraCellId, body: string): string => {
  const isDecal = id.startsWith('flowerbed_');
  const outline = isDecal
    ? ''
    : '\n  outline edge { mode = sel_out; strength = 1; inner_rim = true; }';
  return `ashfox 1\nsprite ${id} {\n  import "std/sprite/tile/flora" as flora;\n  profile = ${isDecal ? 'decal' : 'item'};\n  canvas = (64px, 64px);\n${body}${outline}\n}\n`;
};

const blade = (
  n: string,
  fx: number,
  fy: number,
  tx: number,
  ty: number,
  bw: number,
  tw: number,
  b: number,
  c: number,
  mat: string,
): string =>
  `  blade ${n} { from = (${fx}px, ${fy}px); to = (${tx}px, ${ty}px); base_width = ${bw}px; tip_width = ${tw}px; belly = ${b}px; curve = ${c}px; material = flora.${mat}; shade { form = round; light = top_left; contrast = 2; } }`;

const cap = (
  n: string,
  fx: number,
  fy: number,
  tx: number,
  ty: number,
  r: number,
  r2: number,
  mat: string,
): string =>
  `  capsule ${n} { from = (${fx}px, ${fy}px); to = (${tx}px, ${ty}px); radius = ${r}px; r2 = ${r2}px; material = flora.${mat}; shade { form = cylinder; light = top_left; contrast = 2; } }`;

const ell = (n: string, cx: number, cy: number, rx: number, ry: number, mat: string): string =>
  `  ellipse ${n} { cx = ${cx}px; cy = ${cy}px; rx = ${rx}px; ry = ${ry}px; material = flora.${mat}; shade { form = round; light = top_left; contrast = 2; } }`;

const cir = (n: string, cx: number, cy: number, r: number, mat: string, c = 2): string =>
  `  circle ${n} { cx = ${cx}px; cy = ${cy}px; radius = ${r}px; material = flora.${mat}; shade { form = round; light = top_left; contrast = ${c}; } }`;

const star = (
  n: string,
  cx: number,
  cy: number,
  or: number,
  ir: number,
  pts: number,
  rnd: number,
  mat: string,
): string =>
  `  star ${n} { cx = ${cx}px; cy = ${cy}px; outer_r = ${or}px; inner_r = ${ir}px; points = ${pts}; roundness = ${rnd}px; material = flora.${mat}; shade { form = round; light = top_left; contrast = 2; } }`;

const FLORA_DEFAULT_BODIES: Readonly<Record<FloraCellId, readonly string[]>> = {
  short_grass: [
    blade('left_outer', 18, 64, 6, 34, 7, 1.5, 1, -3, 'biome_leaf'),
    blade('left_inner', 26, 64, 18, 26, 8, 1.5, 1.5, -2, 'biome_leaf'),
    blade('center_blade', 32, 64, 34, 22, 9, 1.5, 1.5, 2, 'biome_leaf_tip'),
    blade('right_inner', 40, 64, 47, 28, 8, 1.5, 1.5, 2, 'biome_leaf'),
    blade('right_outer', 47, 64, 58, 36, 7, 1.5, 1, 3, 'biome_leaf'),
  ],
  tall_grass: [
    blade('left_outer', 16, 64, 5, 20, 7, 1.5, 1.5, -4, 'biome_leaf'),
    blade('left_mid', 24, 64, 15, 9, 8, 1.5, 1.5, -3, 'biome_leaf_tip'),
    blade('center_tall', 32, 64, 31, 4, 9, 1.5, 1.5, 2, 'biome_leaf_tip'),
    blade('right_mid', 40, 64, 48, 10, 8, 1.5, 1.5, 3, 'biome_leaf'),
    blade('right_outer', 48, 64, 59, 22, 7, 1.5, 1.5, 4, 'biome_leaf'),
  ],
  double_tall_grass_lower: [
    blade('left_stalk', 16, 64, 11, 0, 9, 5, 1, -2, 'biome_leaf'),
    blade('left_mid', 25, 64, 22, 0, 9, 5, 1, -1, 'biome_leaf'),
    blade('center_stalk', 33, 64, 33, 0, 10, 5.5, 1, 1, 'biome_leaf_tip'),
    blade('right_mid', 42, 64, 44, 0, 9, 5, 1, 2, 'biome_leaf'),
    blade('right_stalk', 50, 64, 54, 4, 8, 4.5, 1, 3, 'biome_leaf'),
  ],
  double_tall_grass_upper: [
    blade('left_tip', 12, 64, 4, 18, 6, 1.2, 1, -4, 'biome_leaf'),
    blade('left_mid_tip', 22, 64, 16, 8, 6, 1.2, 1, -3, 'biome_leaf_tip'),
    blade('center_tip', 33, 64, 35, 4, 6.5, 1.2, 1, 2, 'biome_leaf_tip'),
    blade('right_mid_tip', 44, 64, 50, 12, 6, 1.2, 1, 3, 'biome_leaf'),
    blade('right_tip', 53, 64, 60, 24, 5.5, 1.2, 1, 4, 'biome_leaf'),
  ],
  fern: [
    cap('spine', 32, 64, 32, 14, 3, 1.2, 'biome_leaf'),
    blade('frond_l1', 30, 54, 7, 42, 8, 1.5, 2, -3, 'biome_leaf'),
    blade('frond_r1', 34, 54, 57, 42, 8, 1.5, 2, 3, 'biome_leaf'),
    blade('frond_l2', 30, 40, 9, 26, 7.5, 1.5, 2, -3, 'biome_leaf_tip'),
    blade('frond_r2', 34, 40, 55, 26, 7.5, 1.5, 2, 3, 'biome_leaf_tip'),
    blade('frond_l3', 31, 26, 17, 14, 6, 1.2, 1.5, -2, 'biome_leaf_tip'),
    blade('frond_r3', 33, 26, 47, 14, 6, 1.2, 1.5, 2, 'biome_leaf_tip'),
  ],
  large_fern_lower: [
    cap('spine', 32, 64, 32, 0, 4, 3, 'biome_leaf'),
    blade('frond_l1', 30, 56, 4, 42, 10, 2, 2.5, -4, 'biome_leaf'),
    blade('frond_r1', 34, 56, 60, 42, 10, 2, 2.5, 4, 'biome_leaf'),
    blade('frond_l2', 30, 34, 5, 18, 9.5, 2, 2.5, -4, 'biome_leaf_tip'),
    blade('frond_r2', 34, 34, 59, 18, 9.5, 2, 2.5, 4, 'biome_leaf_tip'),
    blade('frond_l3', 30, 14, 10, 2, 8, 1.8, 2, -2, 'biome_leaf'),
    blade('frond_r3', 34, 14, 54, 2, 8, 1.8, 2, 2, 'biome_leaf'),
  ],
  large_fern_upper: [
    cap('spine', 32, 64, 32, 8, 3, 1.2, 'biome_leaf'),
    blade('frond_l1', 30, 52, 8, 36, 8.5, 1.6, 2, -3, 'biome_leaf'),
    blade('frond_r1', 34, 52, 56, 36, 8.5, 1.6, 2, 3, 'biome_leaf'),
    blade('frond_l2', 30, 34, 13, 18, 7, 1.4, 1.5, -2, 'biome_leaf_tip'),
    blade('frond_r2', 34, 34, 51, 18, 7, 1.4, 1.5, 2, 'biome_leaf_tip'),
    blade('crown', 32, 20, 32, 5, 6, 1.2, 1, 0, 'biome_leaf_tip'),
  ],
  arid_scrub: [
    cap('trunk', 32, 64, 32, 42, 4.2, 3, 'brown_cap'),
    cap('left_branch', 31, 46, 9, 24, 3.2, 1.6, 'arid_twig'),
    cap('left_fork', 20, 35, 15, 13, 2.6, 1.4, 'arid_twig'),
    cap('right_branch', 33, 46, 55, 26, 3.2, 1.6, 'arid_twig'),
    cap('right_fork', 44, 36, 49, 14, 2.6, 1.4, 'arid_twig'),
    cap('center_twig', 32, 44, 34, 13, 2.8, 1.4, 'arid_twig'),
  ],
  alpine_sedge: [
    blade('tuft_l1', 22, 64, 8, 38, 6, 1.4, 1, -4, 'biome_leaf'),
    blade('tuft_l2', 28, 64, 18, 28, 6.5, 1.4, 1, -2, 'biome_leaf_tip'),
    blade('tuft_c', 32, 64, 32, 24, 7, 1.4, 1, 1, 'biome_leaf_tip'),
    blade('tuft_r1', 37, 64, 46, 29, 6.5, 1.4, 1, 2, 'biome_leaf'),
    blade('tuft_r2', 43, 64, 56, 39, 6, 1.4, 1, 4, 'biome_leaf'),
  ],
  cattail_reeds_lower: [
    cap('stem_left', 22, 64, 21, 0, 2.8, 2.4, 'reed_stem'),
    cap('stem_right', 40, 64, 41, 0, 2.8, 2.4, 'reed_stem'),
    blade('leaf_left', 20, 64, 6, 14, 6.5, 1.5, 1, -4, 'reed_stem'),
    blade('leaf_mid', 32, 64, 30, 6, 6, 1.5, 1, -2, 'reed_stem'),
    blade('leaf_right', 43, 64, 57, 18, 6.5, 1.5, 1, 4, 'reed_stem'),
  ],
  cattail_reeds_upper: [
    cap('stem_left', 21, 64, 20, 6, 2.2, 1.2, 'reed_stem'),
    cap('stem_right', 41, 64, 42, 12, 2.2, 1.2, 'reed_stem'),
    cap('head_left', 20, 34, 20, 16, 4.5, 4.2, 'cattail_head'),
    cap('head_right', 42, 42, 42, 24, 4.4, 4.1, 'cattail_head'),
    blade('reed_tip', 30, 64, 28, 10, 4.5, 1.2, 1, -2, 'reed_stem'),
  ],
  poppy: [
    cap('stem', 32, 64, 32, 32, 2.6, 2, 'flower_stem'),
    blade('leaf_l', 31, 54, 17, 43, 6, 1.5, 1.5, -2, 'flower_stem'),
    blade('leaf_r', 33, 52, 47, 41, 6, 1.5, 1.5, 2, 'flower_stem'),
    ell('petal_l', 25, 28, 9, 8, 'poppy_petal'),
    ell('petal_r', 39, 28, 9, 8, 'poppy_petal'),
    ell('petal_top', 32, 22, 10, 8, 'poppy_petal'),
    cir('core', 32, 28, 4.5, 'poppy_core'),
  ],
  dandelion: [
    cap('stem', 32, 64, 32, 34, 2.4, 1.8, 'flower_stem'),
    blade('leaf_l', 30, 58, 14, 46, 6.5, 1.5, 1.5, -2, 'flower_stem'),
    blade('leaf_r', 34, 58, 50, 46, 6.5, 1.5, 1.5, 2, 'flower_stem'),
    star('bloom', 32, 28, 12, 8, 12, 1, 'dandelion_gold'),
    cir('crown', 32, 28, 6.5, 'dandelion_gold'),
  ],
  cornflower: [
    cap('stem', 32, 64, 32, 30, 2.4, 1.8, 'flower_stem'),
    blade('leaf_l', 30, 54, 16, 40, 5.5, 1.4, 1, -2, 'flower_stem'),
    blade('leaf_r', 34, 50, 48, 38, 5.5, 1.4, 1, 2, 'flower_stem'),
    star('petals', 32, 24, 13, 6.5, 8, 1, 'cornflower_blue'),
    cir('core', 32, 24, 4, 'cornflower_core'),
  ],
  oxeye_daisy: [
    cap('stem', 32, 64, 32, 30, 2.4, 1.8, 'flower_stem'),
    blade('leaf_l', 31, 56, 16, 44, 6, 1.4, 1.5, -2, 'flower_stem'),
    blade('leaf_r', 33, 52, 48, 42, 6, 1.4, 1.5, 2, 'flower_stem'),
    star('petals', 32, 24, 14, 7, 10, 1.5, 'daisy_white'),
    cir('disc', 32, 24, 5.5, 'daisy_gold'),
  ],
  allium: [
    cap('stem', 32, 64, 32, 26, 2.6, 2, 'flower_stem'),
    blade('leaf_l', 30, 62, 14, 42, 6, 1.5, 1, -3, 'flower_stem'),
    blade('leaf_r', 34, 62, 50, 44, 6, 1.5, 1, 3, 'flower_stem'),
    star('umbel_outer', 32, 21, 13, 9.5, 12, 1.5, 'allium_violet'),
    cir('umbel_core', 32, 21, 9, 'allium_violet'),
  ],
  lilac_lower: [
    cap('stem_l', 24, 64, 22, 0, 2.8, 2.2, 'flower_stem'),
    cap('stem_r', 40, 64, 42, 0, 2.8, 2.2, 'flower_stem'),
    blade('leaf_l1', 23, 50, 7, 34, 8, 1.8, 2, -2, 'flower_stem'),
    blade('leaf_r1', 41, 48, 57, 32, 8, 1.8, 2, 2, 'flower_stem'),
    ell('cluster_l', 19, 18, 10, 9, 'lilac_bloom'),
    ell('cluster_r', 44, 22, 10, 9, 'lilac_bloom'),
  ],
  lilac_upper: [
    cap('stem_l', 22, 64, 24, 24, 2.4, 1.6, 'flower_stem'),
    cap('stem_r', 42, 64, 40, 28, 2.4, 1.6, 'flower_stem'),
    ell('cluster_l', 22, 32, 11, 10, 'lilac_bloom'),
    ell('cluster_r', 42, 36, 11, 10, 'lilac_bloom'),
    ell('cluster_top', 32, 18, 12, 11, 'lilac_bloom'),
  ],
  flowerbed_clover: [
    cir('cl_a1', 14, 16, 6.5, 'clover_leaf'),
    cir('cl_a2', 22, 22, 6, 'clover_leaf'),
    cir('cl_b1', 44, 15, 7, 'clover_leaf'),
    cir('cl_b2', 50, 24, 6, 'clover_leaf'),
    cir('cl_c1', 32, 36, 7.5, 'clover_leaf'),
    cir('cl_d1', 16, 48, 6.5, 'clover_leaf'),
    cir('cl_e1', 47, 47, 7, 'clover_leaf'),
    cir('bloom_a', 32, 36, 3, 'daisy_white'),
  ],
  flowerbed_petals: [
    cir('leaf_a', 18, 20, 7, 'clover_leaf'),
    cir('leaf_b', 46, 24, 7, 'clover_leaf'),
    cir('leaf_c', 28, 46, 7.5, 'clover_leaf'),
    ell('petal_a', 16, 18, 5, 4, 'petal_pink'),
    ell('petal_b', 46, 20, 5.5, 4, 'petal_pink'),
    ell('petal_c', 30, 44, 5.5, 4.5, 'petal_cream'),
    ell('petal_d', 48, 46, 5, 4, 'petal_pink'),
    cir('center_gold', 30, 44, 2.5, 'dandelion_gold'),
  ],
  red_mushroom: [
    cap('stipe', 32, 64, 32, 38, 6.5, 5, 'mushroom_stem'),
    ell('cap', 32, 34, 18, 12, 'red_cap'),
    cir('spot_l', 22, 32, 3, 'cap_spot', 1),
    cir('spot_c', 33, 27, 3.2, 'cap_spot', 1),
    cir('spot_r', 42, 34, 2.8, 'cap_spot', 1),
  ],
  brown_mushroom: [
    cap('stipe_main', 28, 64, 28, 40, 5.5, 4.2, 'mushroom_stem'),
    ell('cap_main', 28, 36, 15, 9, 'brown_cap'),
    cap('stipe_small', 46, 64, 46, 48, 3.8, 3, 'mushroom_stem'),
    ell('cap_small', 46, 45, 9.5, 6, 'brown_cap'),
  ],
};

/** Compiles all 22 built-in 64x64 native `.ashfox` SDF ground flora sprites. */
export const compileDefaultFloraSprites = (): ReadonlyMap<FloraCellId, SpriteProduct> => {
  const files = new Map<string, DirectoryFile>([
    [FLORA_STD_MODULE_PATH, { path: FLORA_STD_MODULE_PATH, source: FLORA_STD_MODULE_SOURCE }],
  ]);
  for (const id of FLORA_CELL_IDS) {
    const path = `assets/sprites/flora/${id}.ashfox`;
    files.set(path, {
      path,
      source: wrapSprite(id, FLORA_DEFAULT_BODIES[id].join('\n')),
    });
  }
  const parsed = new Map<string, SpriteSourceUnit>();
  const compiled = new Map<FloraCellId, SpriteProduct>();
  for (const id of FLORA_CELL_IDS) {
    const entryPath = `assets/sprites/flora/${id}.ashfox`;
    const { result } = compileDirectorySprite(files, entryPath, parsed);
    if (!result.ok) {
      throw new Error(
        `Failed to compile built-in flora sprite ${id}: ${result.diagnostics[0]?.actual ?? 'unknown'}`,
      );
    }
    compiled.set(id, result.products[0]!);
  }
  return compiled;
};
