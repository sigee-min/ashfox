import type { CraftPropKind } from './contract';
import { toBoxes, type BoxRow, type LocalBoxDraft, type StyleMaterials } from './propsGeo';

const fireplaceMantelRows = (w16: number, mat: StyleMaterials): BoxRow[] => [
  ['corbel_l', 0.4, 19.5, 2.2, 3.8, 22.0, 4.2, mat.trim],
  ['corbel_r', w16 - 3.8, 19.5, 2.2, w16 - 0.4, 22.0, 4.2, mat.trim],
  ['kettle_arm', 4.0, 17.5, 6.8, w16 * 0.5 + 0.8, 18.3, 7.6, mat.metal],
  ['kettle_body', w16 * 0.5 - 2.0, 12.2, 5.4, w16 * 0.5 + 2.0, 15.8, 9.4, mat.metal],
  ['mantle', 0, 22, 1.6, w16, 25, 16, mat.wood],
  ['mantle_trim', 0.5, 21.4, 2.2, w16 - 0.5, 22, 3.2, mat.metal],
  ['mantle_cand_l', 1.4, 25.0, 2.6, 2.8, 27.4, 4.0, 'gold_block'],
  ['mantle_fl_l', 1.7, 27.4, 2.9, 2.5, 28.5, 3.7, 'hearth_ember', 'emissive', mat.emberCoreColor],
  ['mantle_cand_r', w16 - 2.8, 25.0, 2.6, w16 - 1.4, 27.4, 4.0, 'gold_block'],
  [
    'mantle_fl_r',
    w16 - 2.5,
    27.4,
    2.9,
    w16 - 1.7,
    28.5,
    3.7,
    'hearth_ember',
    'emissive',
    mat.emberCoreColor,
  ],
  ['hood', 1.8, 25, 6.0, w16 - 1.8, 30.5, 16, mat.stone],
  ['hood_upper', 3.4, 30.5, 7.8, w16 - 3.4, 36.0, 16, 'deepslate_bricks'],
  ['hood_crown', 2.6, 36.0, 7.0, w16 - 2.6, 37.8, 16, mat.stone],
];

export const buildFireplaceBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] => {
  const [st, mt, dw] = [mat.stone, mat.metal, mat.darkWood];
  return toBoxes([
    ['hearth', 0, 0, 0, w16, 2.2, 16, st],
    ['hearth_lip', 1.2, 2.2, 1.0, w16 - 1.2, 3.2, 15.0, st],
    ['kerb_l', 0.4, 2.2, 0.8, 2.0, 3.6, 4.2, st],
    ['kerb_r', w16 - 2.0, 2.2, 0.8, w16 - 0.4, 3.6, 4.2, st],
    ['jamb_l', 0, 3.2, 4, 4, 22, 16, st],
    ['jamb_r', w16 - 4, 3.2, 4, w16, 22, 16, st],
    ['fireback', 4, 3.2, 12.2, w16 - 4, 22, 16, dw],
    ['fireback_rib', 5, 6.0, 11.5, w16 - 5, 19.0, 12.2, st],
    ['andiron_l', 4.6, 3.2, 5.0, 5.6, 5.4, 10.8, mt],
    ['andiron_r', w16 - 5.6, 3.2, 5.0, w16 - 4.6, 5.4, 10.8, mt],
    ['grate_rail', 4.6, 4.4, 5.4, w16 - 4.6, 5.0, 6.0, mt],
    ['grate_back', 4.6, 4.4, 9.6, w16 - 4.6, 5.0, 10.2, mt],
    ['log_a', 5.2, 4.8, 6.4, w16 - 5.2, 6.4, 8.2, dw],
    ['log_b', 6.0, 5.2, 8.0, w16 - 6.0, 6.8, 9.8, dw],
    ['embers', 5.2, 3.2, 6.0, w16 - 5.2, 5.0, 11.6, 'hearth_ember', 'emissive', mat.emberColor],
    ['flame', 6.4, 6.4, 7.2, w16 - 6.4, 11.6, 10.4, 'hearth_ember', 'emissive', mat.emberColor],
    [
      'flame_core',
      7.4,
      7.0,
      7.8,
      w16 - 7.4,
      10.0,
      9.8,
      'hearth_ember',
      'emissive',
      mat.emberCoreColor,
    ],
    ...fireplaceMantelRows(w16, mat),
  ]);
};

export const buildCookingStoveBoxes = (
  w16: number,
  mat: StyleMaterials,
): readonly LocalBoxDraft[] => {
  const [st, mt, dw] = [mat.stone, mat.metal, mat.darkWood];
  return toBoxes([
    ['hearth_base', 0.4, 0, 1.0, w16 - 0.4, 3.0, 15.6, st],
    ['side_l', 0.6, 3.0, 1.4, 3.8, 14.5, 15.4, st],
    ['side_r', w16 - 3.8, 3.0, 1.4, w16 - 0.6, 14.5, 15.4, st],
    ['back_wall', 3.8, 3.0, 11.8, w16 - 3.8, 14.5, 15.4, st],
    ['firebox_ash', 3.8, 3.0, 3.2, w16 - 3.8, 4.4, 11.8, dw],
    ['embers', 4.4, 4.4, 4.2, w16 - 4.4, 6.2, 10.8, 'hearth_ember', 'emissive', mat.emberColor],
    [
      'flame_core',
      5.8,
      6.2,
      5.4,
      w16 - 5.8,
      9.2,
      9.6,
      'hearth_ember',
      'emissive',
      mat.emberCoreColor,
    ],
    ['iron_grate', 3.4, 12.6, 2.2, w16 - 3.4, 13.6, 12.2, mt],
    ['cook_top', 0.2, 13.6, 1.0, w16 - 0.2, 15.2, 15.6, mt],
    ['kettle_body', 4.2, 15.2, 4.6, 9.2, 19.4, 9.6, mt],
    ['kettle_lid', 4.8, 19.4, 5.2, 8.6, 20.4, 9.0, 'copper_block'],
    ['pan_base', w16 - 8.2, 15.2, 5.2, w16 - 4.0, 16.8, 9.4, 'copper_block'],
    ['herb_hang', 1.4, 18.2, 9.2, 3.4, 22.6, 11.2, 'leaves'],
    ['flue_hood', 2.0, 23.0, 6.0, w16 - 2.0, 29.0, 15.6, st],
    ['flue_chimney', 3.6, 29.0, 8.2, w16 - 3.6, 36.0, 15.6, 'deepslate_bricks'],
  ]);
};

export const buildPotRackBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['chain_l', 2.4, 6.5, 7.4, 3.4, 14.0, 8.6, mat.metal],
    ['chain_r', w16 - 3.4, 6.5, 7.4, w16 - 2.4, 14.0, 8.6, mat.metal],
    ['bar_f', 1.4, 5.4, 5.4, w16 - 1.4, 6.5, 6.4, mat.metal],
    ['bar_b', 1.4, 5.4, 9.6, w16 - 1.4, 6.5, 10.6, mat.metal],
    ['cross_l', 1.8, 5.4, 5.4, 2.8, 6.5, 10.6, mat.metal],
    ['cross_r', w16 - 2.8, 5.4, 5.4, w16 - 1.8, 6.5, 10.6, mat.metal],
    ['pot_a', 3.4, 1.4, 6.0, 6.8, 5.4, 9.4, 'copper_block'],
    ['pot_b', w16 * 0.5 - 2.0, 0.6, 5.8, w16 * 0.5 + 2.0, 5.4, 9.8, mat.metal],
    ['ladle', w16 - 5.4, 1.8, 7.2, w16 - 4.0, 5.4, 8.6, 'copper_block'],
  ]);

export const buildWashstandBoxes = (mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['leg_fl', 1.6, 0, 2.2, 3.0, 11.4, 3.6, mat.darkWood],
    ['leg_fr', 13.0, 0, 2.2, 14.4, 11.4, 3.6, mat.darkWood],
    ['leg_bl', 1.6, 0, 13.2, 3.0, 11.4, 14.6, mat.darkWood],
    ['leg_br', 13.0, 0, 13.2, 14.4, 11.4, 14.6, mat.darkWood],
    ['lower_shelf', 2.4, 3.2, 2.8, 13.6, 4.2, 14.0, mat.wood],
    ['towel_fold', 3.6, 4.2, 4.2, 9.2, 5.8, 9.8, 'plaster_cream'],
    ['top', 1.0, 11.4, 1.6, 15.0, 12.6, 15.2, mat.trim],
    ['splash_back', 1.2, 12.6, 14.0, 14.8, 17.8, 15.2, mat.wood],
    ['basin_rim', 3.4, 12.6, 4.0, 10.2, 15.0, 10.8, 'plaster_white'],
    ['basin_water', 4.2, 14.2, 4.8, 9.4, 14.8, 10.0, 'stained_glass', 'translucent', '#7cb8cc'],
    ['pitcher_body', 10.8, 12.6, 6.2, 13.6, 16.4, 9.0, 'terracotta'],
    ['pitcher_neck', 11.4, 16.4, 6.8, 13.0, 17.8, 8.4, 'plaster_cream'],
  ]);

export const buildLoomBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['foot_l', 1.0, 0, 2.0, 3.0, 2.0, 14.0, mat.darkWood],
    ['foot_r', w16 - 3.0, 0, 2.0, w16 - 1.0, 2.0, 14.0, mat.darkWood],
    ['post_l', 1.2, 2.0, 6.8, 2.8, 25.5, 8.8, mat.trim],
    ['post_r', w16 - 2.8, 2.0, 6.8, w16 - 1.2, 25.5, 8.8, mat.trim],
    ['top_beam', 0.8, 24.5, 6.4, w16 - 0.8, 26.6, 9.2, mat.darkWood],
    ['mid_beam', 2.8, 10.0, 6.6, w16 - 2.8, 11.6, 9.0, mat.wood],
    ['cloth_woven', 3.2, 11.6, 7.2, w16 - 3.2, 18.4, 8.4, mat.fabric],
    ['warp_threads', 3.4, 18.4, 7.5, w16 - 3.4, 24.5, 8.1, 'plaster_cream'],
    ['shuttle', 4.4, 18.2, 6.2, 9.6, 19.2, 7.2, mat.accent],
    ['treadle_l', 4.6, 0.4, 3.4, 6.6, 1.4, 11.8, mat.wood],
    ['treadle_r', w16 - 6.6, 0.4, 3.4, w16 - 4.6, 1.4, 11.8, mat.wood],
  ]);

export const buildWoodpileBoxes = (mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['cradle_l', 1.2, 0, 2.2, 2.4, 9.6, 13.8, mat.metal],
    ['cradle_r', 13.6, 0, 2.2, 14.8, 9.6, 13.8, mat.metal],
    ['log_r1a', 2.4, 0.6, 2.6, 6.4, 3.6, 13.2, mat.darkWood],
    ['log_r1b', 6.4, 0.6, 3.0, 10.2, 3.6, 13.6, mat.wood],
    ['log_r1c', 10.2, 0.6, 2.4, 13.6, 3.6, 13.0, mat.darkWood],
    ['log_r2a', 3.0, 3.6, 2.8, 7.0, 6.6, 13.4, mat.wood],
    ['log_r2b', 7.2, 3.6, 2.6, 11.2, 6.6, 13.2, mat.darkWood],
    ['log_r3a', 4.8, 6.6, 3.2, 9.2, 9.4, 13.0, mat.wood],
    ['kindling', 10.0, 6.6, 4.2, 13.0, 8.2, 11.8, mat.trim],
  ]);

export const buildGrainSacksBoxes = (mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['sack_a_base', 1.4, 0, 2.2, 8.4, 8.2, 9.2, 'plaster_cream'],
    ['sack_a_neck', 3.4, 8.2, 4.2, 6.4, 10.2, 7.2, 'oak_planks'],
    ['sack_a_tie', 3.2, 8.0, 4.0, 6.6, 8.8, 7.4, mat.darkWood],
    ['sack_b_base', 7.8, 0, 5.4, 14.4, 7.4, 12.6, 'oak_planks'],
    ['sack_b_neck', 9.8, 7.4, 7.4, 12.4, 9.2, 10.2, 'plaster_cream'],
    ['sack_c_lean', 2.2, 0, 8.8, 8.8, 5.6, 14.4, 'plaster_cream'],
    ['scoop', 9.4, 0, 2.2, 12.6, 1.8, 4.4, mat.wood],
  ]);

export const buildLinenBasketBoxes = (mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['basket_base', 3.2, 0, 3.2, 12.8, 1.4, 12.8, mat.darkWood],
    ['basket_w', 2.8, 1.4, 2.8, 4.0, 9.4, 13.2, mat.wood],
    ['basket_e', 12.0, 1.4, 2.8, 13.2, 9.4, 13.2, mat.wood],
    ['basket_n', 4.0, 1.4, 2.8, 12.0, 9.4, 4.0, mat.wood],
    ['basket_s', 4.0, 1.4, 12.0, 12.0, 9.4, 13.2, mat.wood],
    ['basket_rim', 2.5, 9.2, 2.5, 13.5, 10.2, 13.5, mat.trim],
    ['cloth_lo', 4.0, 1.4, 4.0, 12.0, 8.8, 12.0, 'plaster_cream'],
    ['cloth_top', 4.6, 8.8, 4.8, 11.2, 11.4, 10.8, mat.fabric],
    ['cloth_drape', 5.4, 7.2, 12.6, 9.8, 10.6, 14.0, 'plaster_white'],
  ]);

export const buildSpiceShelfBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['back_board', 0.4, -2.0, 14.8, w16 - 0.4, 9.2, 16.0, mat.darkWood],
    ['plank_lo', 0.4, 0, 10.0, w16 - 0.4, 1.4, 15.4, mat.wood],
    ['plank_hi', 0.4, 5.4, 10.4, w16 - 0.4, 6.6, 15.4, mat.wood],
    ['jar_a', 2.0, 1.4, 11.2, 4.2, 4.6, 13.4, 'terracotta'],
    ['jar_b', 5.2, 1.4, 11.4, 7.2, 4.2, 13.4, 'plaster_cream'],
    ['bottle', 8.4, 1.4, 11.6, 10.2, 5.0, 13.4, 'stained_glass', 'translucent', '#8cb87a'],
    ['herb_bundle', w16 - 4.4, -2.6, 11.2, w16 - 2.0, 0.2, 13.6, 'leaves'],
    ['top_pot', 2.6, 6.6, 11.4, 5.4, 9.6, 14.2, 'copper_block'],
  ]);

export const buildToolRackBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['rail_hi', 0.8, 16.0, 14.4, w16 - 0.8, 18.4, 16.0, mat.darkWood],
    ['rail_lo', 0.8, 8.0, 14.4, w16 - 0.8, 10.2, 16.0, mat.darkWood],
    ['tongs_a', 2.4, 5.5, 13.2, 3.8, 17.5, 14.4, mat.metal],
    ['hammer_h', 6.4, 6.5, 13.4, 7.6, 16.5, 14.4, mat.wood],
    ['hammer_hd', 5.4, 15.2, 12.8, 8.6, 17.4, 14.6, mat.metal],
    ['poker', 10.6, 4.8, 13.4, 11.8, 17.6, 14.4, mat.metal],
    ['sword_blade', 12.4, 6.0, 13.2, 13.4, 16.6, 14.2, 'iron_block'],
    ['sword_guard', 11.4, 15.6, 13.0, 14.4, 16.4, 14.4, 'gold_block'],
    ['horseshoe', w16 - 4.0, 10.6, 13.2, w16 - 1.6, 13.2, 14.4, mat.metal],
  ]);

export const buildQuenchTroughBoxes = (
  w16: number,
  mat: StyleMaterials,
): readonly LocalBoxDraft[] =>
  toBoxes([
    ['base', 1.0, 0, 2.2, w16 - 1.0, 2.2, 13.8, mat.stone],
    ['wall_n', 1.0, 2.2, 2.2, w16 - 1.0, 11.2, 3.8, mat.darkWood],
    ['wall_s', 1.0, 2.2, 12.2, w16 - 1.0, 11.2, 13.8, mat.darkWood],
    ['wall_w', 1.0, 2.2, 3.8, 2.6, 11.2, 12.2, mat.darkWood],
    ['wall_e', w16 - 2.6, 2.2, 3.8, w16 - 1.0, 11.2, 12.2, mat.darkWood],
    ['iron_band', 0.8, 5.2, 2.0, w16 - 0.8, 6.6, 14.0, mat.metal],
    ['water', 2.6, 2.4, 3.8, w16 - 2.6, 10.2, 12.2, 'stained_glass', 'translucent', '#4a7d96'],
    ['tongs_rest', 3.4, 10.8, 2.6, 5.0, 11.8, 11.6, mat.metal],
  ]);

export const buildAnvilBoxes = (mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['stump', 3.2, 0, 3.2, 12.8, 7.6, 12.8, mat.darkWood],
    ['stump_hoop', 3.0, 5.2, 3.0, 13.0, 6.4, 13.0, mat.metal],
    ['anvil_foot', 3.6, 7.6, 4.4, 12.4, 9.6, 11.6, mat.metal],
    ['anvil_waist', 5.2, 9.6, 5.4, 10.8, 12.2, 10.6, mat.metal],
    ['anvil_face', 2.2, 12.2, 4.2, 12.8, 15.0, 11.8, mat.metal],
    ['anvil_horn', 12.8, 12.8, 6.2, 15.6, 14.8, 9.8, mat.metal],
    ['hammer', 4.6, 15.0, 5.8, 9.2, 16.2, 7.2, mat.wood],
    ['hot_ingot', 8.8, 15.0, 8.2, 12.0, 16.0, 10.0, 'hearth_ember', 'emissive', mat.emberColor],
  ]);

export const buildBenchBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['leg_l', 2.0, 0, 4.2, 3.8, 7.0, 11.8, mat.darkWood],
    ['leg_r', w16 - 3.8, 0, 4.2, w16 - 2.0, 7.0, 11.8, mat.darkWood],
    ['stretcher', 3.8, 2.4, 7.2, w16 - 3.8, 3.8, 8.8, mat.darkWood],
    ['seat', 0.8, 7.0, 3.2, w16 - 0.8, 8.6, 12.8, mat.wood],
    ['seat_trim', 0.6, 7.2, 3.0, w16 - 0.6, 8.2, 3.4, mat.trim],
  ]);

export const CRAFT_PROP_KINDS: ReadonlySet<CraftPropKind> = new Set<CraftPropKind>([
  'cooking_stove',
  'pot_rack',
  'washstand',
  'loom',
  'woodpile',
  'grain_sacks',
  'linen_basket',
  'spice_shelf',
  'tool_rack',
  'quench_trough',
  'anvil',
  'bench',
]);

export const isCraftPropKind = (kind: string): kind is CraftPropKind =>
  (CRAFT_PROP_KINDS as ReadonlySet<string>).has(kind);

export const buildCraftPropBoxes = (
  kind: CraftPropKind,
  w16: number,
  mat: StyleMaterials,
): readonly LocalBoxDraft[] => {
  const builders: Readonly<Record<typeof kind, () => readonly LocalBoxDraft[]>> = {
    cooking_stove: () => buildCookingStoveBoxes(w16, mat),
    pot_rack: () => buildPotRackBoxes(w16, mat),
    washstand: () => buildWashstandBoxes(mat),
    loom: () => buildLoomBoxes(w16, mat),
    woodpile: () => buildWoodpileBoxes(mat),
    grain_sacks: () => buildGrainSacksBoxes(mat),
    linen_basket: () => buildLinenBasketBoxes(mat),
    spice_shelf: () => buildSpiceShelfBoxes(w16, mat),
    tool_rack: () => buildToolRackBoxes(w16, mat),
    quench_trough: () => buildQuenchTroughBoxes(w16, mat),
    anvil: () => buildAnvilBoxes(mat),
    bench: () => buildBenchBoxes(w16, mat),
  };
  return builders[kind]();
};
