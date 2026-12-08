import type { StyleDnaArch } from './contract';
import { toBoxes, type BoxRow, type LocalBoxDraft, type StyleMaterials } from './propsGeo';

export interface ClutterItemSpec {
  readonly size: readonly [number, number];
  readonly emissive: boolean;
  readonly drafts: readonly LocalBoxDraft[];
}

export type SurfaceFunction =
  | 'dining_table'
  | 'bar_counter'
  | 'shop_counter'
  | 'kitchen_prep'
  | 'smithy_bench'
  | 'nightstand'
  | 'desk'
  | 'shelf_cabinet'
  | 'mantel'
  | 'tech_console';

export const CLUTTER_PALETTES = {
  rustic: [
    'trencher_plate',
    'tankard',
    'bread_loaf',
    'ceramic_pitcher',
    'wooden_bowl',
    'candle_stub',
    'stacked_tomes',
    'folded_linen',
    'herb_jar',
    'ledger_coins',
    'cutting_board',
    'smithy_tools',
    'iron_ingots',
    'water_jug',
    'parchment_ink',
    'spice_jars',
    'brass_scales',
    'craft_wares',
  ],
  nordic: [
    'trencher_plate',
    'tankard',
    'bread_loaf',
    'wooden_bowl',
    'folded_linen',
    'candle_stub',
    'ceramic_pitcher',
    'stacked_tomes',
    'herb_jar',
    'water_jug',
    'parchment_ink',
  ],
  japanese: ['lacquer_tray', 'ceramic_vase', 'rolled_scroll', 'bonsai_dish', 'paper_lantern'],
  modern: ['minimal_books', 'coffee_carafe', 'desk_planter', 'table_lamp', 'photo_stand'],
  scifi: ['datapad', 'sample_canister', 'holo_puck', 'tool_tray', 'diag_beacon'],
  gothic: [
    'brass_candlestick',
    'apothecary_vials',
    'astrolabe',
    'stacked_tomes',
    'rolled_scroll',
    'parchment_ink',
  ],
  industrial: [
    'smithy_tools',
    'iron_ingots',
    'coiled_gauges',
    'tool_tray',
    'tankard',
    'candle_stub',
  ],
  desert: [
    'terracotta_amphora',
    'incense_brazier',
    'rolled_scroll',
    'brass_candlestick',
    'wooden_bowl',
    'spice_jars',
  ],
} as const satisfies Readonly<Record<StyleDnaArch, readonly string[]>>;

export type ClutterKind = (typeof CLUTTER_PALETTES)[StyleDnaArch][number];

/** Curated clutter pools keyed strictly by surface function (hard-cuts generic style bag). */
export const SURFACE_FUNCTION_POOLS: Readonly<Record<SurfaceFunction, readonly ClutterKind[]>> = {
  dining_table: ['trencher_plate', 'tankard', 'bread_loaf', 'candle_stub', 'ceramic_pitcher'],
  bar_counter: ['ceramic_pitcher', 'tankard', 'ledger_coins', 'candle_stub'],
  shop_counter: ['brass_scales', 'ledger_coins', 'craft_wares', 'ceramic_pitcher', 'candle_stub'],
  kitchen_prep: ['cutting_board', 'wooden_bowl', 'herb_jar', 'spice_jars', 'bread_loaf'],
  smithy_bench: ['smithy_tools', 'iron_ingots', 'tool_tray', 'candle_stub'],
  nightstand: ['candle_stub', 'stacked_tomes', 'water_jug'],
  desk: ['parchment_ink', 'stacked_tomes', 'rolled_scroll', 'candle_stub'],
  shelf_cabinet: ['stacked_tomes', 'herb_jar', 'folded_linen', 'ceramic_pitcher', 'spice_jars'],
  mantel: ['brass_candlestick', 'ceramic_pitcher', 'herb_jar', 'stacked_tomes'],
  tech_console: ['datapad', 'holo_puck', 'sample_canister', 'diag_beacon'],
};

const item = (
  w: number,
  d: number,
  emissive: boolean,
  rows: readonly BoxRow[],
): ClutterItemSpec => ({
  size: [w, d],
  emissive,
  drafts: toBoxes(rows),
});

const warmClutterItem = (kind: ClutterKind, m: StyleMaterials): ClutterItemSpec | null => {
  const map: Partial<Record<ClutterKind, ClutterItemSpec>> = {
    ceramic_pitcher: item(2.8, 2.8, false, [
      ['body', 0.4, 0, 0.4, 2.2, 2.8, 2.2, 'terracotta'],
      ['neck', 0.8, 2.8, 0.8, 1.8, 3.8, 1.8, 'plaster_cream'],
      ['handle', 2.2, 1.0, 1.0, 2.7, 2.5, 1.6, m.trim],
    ]),
    wooden_bowl: item(3.4, 3.4, false, [
      ['bowl', 0.2, 0, 0.2, 3.2, 1.2, 3.2, m.wood],
      ['contents', 0.6, 1.2, 0.6, 2.8, 1.8, 2.8, 'terracotta'],
    ]),
    folded_linen: item(3.6, 3.0, false, [
      ['fold_lo', 0.2, 0, 0.2, 3.4, 0.9, 2.8, 'plaster_cream'],
      ['fold_hi', 0.4, 0.9, 0.4, 3.2, 1.6, 2.6, m.fabric],
      ['ribbon', 1.4, 1.6, 0.3, 2.2, 1.8, 2.7, m.trim],
    ]),
    candle_stub: item(2.2, 2.2, true, [
      ['dish', 0.1, 0, 0.1, 2.1, 0.5, 2.1, m.metal],
      ['wax', 0.5, 0.5, 0.5, 1.7, 2.4, 1.7, 'plaster_cream'],
      ['flame', 0.7, 2.4, 0.7, 1.5, 3.5, 1.5, 'hearth_ember', 'emissive', m.emberColor],
    ]),
    stacked_tomes: item(3.6, 3.0, false, [
      ['tome_1', 0.1, 0, 0.1, 3.5, 1.0, 2.9, m.fabric],
      ['tome_2', 0.3, 1.0, 0.3, 3.3, 1.9, 2.7, m.darkWood],
      ['tome_3', 0.5, 1.9, 0.4, 3.0, 2.7, 2.5, m.trim],
    ]),
    herb_jar: item(2.4, 2.4, false, [
      ['jar', 0.3, 0, 0.3, 2.1, 2.2, 2.1, 'terracotta'],
      ['cork', 0.6, 2.2, 0.6, 1.8, 2.6, 1.8, m.wood],
      ['sprig', 0.6, 2.6, 0.6, 1.8, 3.7, 1.8, 'leaves'],
    ]),
  };
  return map[kind] ?? null;
};

const zenClutterItem = (kind: ClutterKind, m: StyleMaterials): ClutterItemSpec | null => {
  const map: Partial<Record<ClutterKind, ClutterItemSpec>> = {
    lacquer_tray: item(4.4, 3.2, false, [
      ['tray', 0.1, 0, 0.1, 4.3, 0.6, 3.1, m.darkWood],
      ['cup_a', 0.6, 0.6, 0.7, 2.0, 2.1, 2.1, 'plaster_cream'],
      ['cup_b', 2.4, 0.6, 0.9, 3.8, 2.1, 2.3, 'plaster_cream'],
    ]),
    ceramic_vase: item(2.6, 2.6, false, [
      ['vase', 0.3, 0, 0.3, 2.3, 2.7, 2.3, 'plaster_cream'],
      ['neck', 0.8, 2.7, 0.8, 1.8, 3.6, 1.8, m.trim],
      ['bloom', 0.5, 3.6, 0.5, 2.1, 4.7, 2.1, 'leaves'],
    ]),
    rolled_scroll: item(4.0, 2.0, false, [
      ['scroll', 0.3, 0, 0.3, 3.7, 1.3, 1.7, 'plaster_cream'],
      ['cap_l', 0.1, 0.2, 0.4, 0.4, 1.1, 1.6, m.darkWood],
      ['cap_r', 3.6, 0.2, 0.4, 3.9, 1.1, 1.6, m.darkWood],
      ['tie', 1.7, 1.2, 0.25, 2.3, 1.45, 1.75, m.fabric],
    ]),
    bonsai_dish: item(3.8, 3.4, false, [
      ['dish', 0.1, 0, 0.1, 3.7, 0.8, 3.3, 'smooth_stone'],
      ['trunk', 1.4, 0.8, 1.2, 2.3, 3.0, 2.1, 'dark_oak_planks'],
      ['canopy', 0.6, 2.5, 0.5, 3.2, 4.2, 2.8, 'leaves'],
    ]),
    paper_lantern: item(2.6, 2.6, true, [
      ['base', 0.2, 0, 0.2, 2.4, 0.6, 2.4, m.darkWood],
      ['shade', 0.3, 0.6, 0.3, 2.3, 3.3, 2.3, 'plaster_cream', 'emissive', m.emissiveColor],
      ['cap', 0.2, 3.3, 0.2, 2.4, 3.8, 2.4, m.darkWood],
    ]),
  };
  return map[kind] ?? null;
};

const modernClutterItem = (kind: ClutterKind, m: StyleMaterials): ClutterItemSpec | null => {
  const map: Partial<Record<ClutterKind, ClutterItemSpec>> = {
    minimal_books: item(3.6, 2.8, false, [
      ['bk_a', 0.1, 0, 0.1, 3.5, 0.9, 2.7, 'plaster_white'],
      ['bk_b', 0.3, 0.9, 0.2, 3.2, 1.7, 2.5, m.darkWood],
      ['weight', 1.2, 1.7, 0.9, 2.2, 2.4, 1.9, m.metal],
    ]),
    coffee_carafe: item(3.6, 2.6, false, [
      ['pad', 0.1, 0, 0.2, 2.2, 0.5, 2.3, m.darkWood],
      ['carafe', 0.4, 0.5, 0.5, 1.9, 3.0, 2.0, 'glass', 'translucent'],
      ['lid', 0.5, 3.0, 0.6, 1.8, 3.4, 1.9, m.metal],
      ['mug', 2.3, 0, 0.6, 3.5, 1.7, 1.8, 'plaster_white'],
    ]),
    desk_planter: item(2.6, 2.6, false, [
      ['pot', 0.2, 0, 0.2, 2.4, 1.7, 2.4, 'smooth_stone'],
      ['plant', 0.5, 1.7, 0.5, 2.1, 3.2, 2.1, 'leaves'],
    ]),
    table_lamp: item(2.8, 2.8, true, [
      ['base', 0.4, 0, 0.4, 2.4, 0.6, 2.4, m.metal],
      ['stem', 1.1, 0.6, 1.1, 1.7, 2.4, 1.7, m.metal],
      ['shade', 0.3, 2.4, 0.3, 2.5, 4.1, 2.5, 'stained_glass', 'emissive', m.emissiveColor],
      ['cap', 0.5, 4.1, 0.5, 2.3, 4.5, 2.3, m.metal],
    ]),
    photo_stand: item(2.8, 1.8, false, [
      ['easel', 0.4, 0, 0.2, 2.4, 0.5, 1.6, m.darkWood],
      ['frame', 0.3, 0.5, 0.6, 2.5, 3.1, 1.2, m.metal],
      ['mat', 0.6, 0.8, 0.45, 2.2, 2.8, 0.7, 'plaster_white'],
    ]),
  };
  return map[kind] ?? null;
};

const scifiClutterItem = (kind: ClutterKind, m: StyleMaterials): ClutterItemSpec | null => {
  const map: Partial<Record<ClutterKind, ClutterItemSpec>> = {
    datapad: item(3.2, 2.4, true, [
      ['slate', 0.1, 0, 0.1, 3.1, 0.5, 2.3, 'anodized_metal'],
      ['screen', 0.4, 0.5, 0.4, 2.8, 0.75, 2.0, 'stained_glass', 'emissive', m.emissiveColor],
    ]),
    sample_canister: item(2.2, 2.2, true, [
      ['base', 0.2, 0, 0.2, 2.0, 0.6, 2.0, m.metal],
      ['tube', 0.3, 0.6, 0.3, 1.9, 3.0, 1.9, 'glass', 'translucent'],
      ['core', 0.6, 0.8, 0.6, 1.6, 2.8, 1.6, 'stained_glass', 'emissive', m.emissiveColor],
      ['cap', 0.2, 3.0, 0.2, 2.0, 3.5, 2.0, m.metal],
    ]),
    holo_puck: item(2.8, 2.8, true, [
      ['disc', 0.2, 0, 0.2, 2.6, 0.7, 2.6, 'iron_block'],
      ['ring', 0.5, 0.7, 0.5, 2.3, 1.0, 2.3, 'stained_glass', 'emissive', m.emissiveColor],
      ['holo', 0.7, 1.0, 0.7, 2.1, 3.2, 2.1, 'stained_glass', 'translucent', m.emissiveColor],
    ]),
    tool_tray: item(3.8, 2.6, false, [
      ['tray', 0.1, 0, 0.1, 3.7, 0.6, 2.5, 'corrugated_steel'],
      ['tool_a', 0.4, 0.6, 0.4, 2.8, 1.2, 1.0, 'brushed_metal'],
      ['tool_b', 0.6, 0.6, 1.4, 3.2, 1.3, 2.1, 'copper_block'],
    ]),
    diag_beacon: item(2.0, 2.0, true, [
      ['pod', 0.2, 0, 0.2, 1.8, 1.3, 1.8, 'anodized_metal'],
      ['tip', 0.5, 1.3, 0.5, 1.5, 2.4, 1.5, 'stained_glass', 'emissive', m.emissiveColor],
    ]),
  };
  return map[kind] ?? null;
};

const forgeClutterItem = (kind: ClutterKind, m: StyleMaterials): ClutterItemSpec => {
  const map: Partial<Record<ClutterKind, ClutterItemSpec>> = {
    brass_candlestick: item(2.4, 2.4, true, [
      ['foot', 0.2, 0, 0.2, 2.2, 0.7, 2.2, 'gold_block'],
      ['stem', 0.8, 0.7, 0.8, 1.6, 2.4, 1.6, 'gold_block'],
      ['wax', 0.7, 2.4, 0.7, 1.7, 3.9, 1.7, 'plaster_cream'],
      ['flame', 0.85, 3.9, 0.85, 1.55, 4.9, 1.55, 'hearth_ember', 'emissive', m.emberColor],
    ]),
    apothecary_vials: item(3.6, 2.2, true, [
      ['rack', 0.1, 0, 0.2, 3.5, 0.8, 2.0, m.darkWood],
      ['vial_a', 0.4, 0.8, 0.5, 1.4, 2.8, 1.5, 'stained_glass', 'emissive', m.emissiveColor],
      ['vial_b', 2.0, 0.8, 0.5, 3.0, 2.5, 1.5, 'hearth_ember', 'emissive', m.emberColor],
    ]),
    astrolabe: item(3.0, 3.0, false, [
      ['base', 0.4, 0, 0.4, 2.6, 0.7, 2.6, 'gold_block'],
      ['ring', 0.5, 0.7, 1.1, 2.5, 3.2, 1.9, 'gold_block'],
      ['core', 1.1, 1.5, 1.1, 1.9, 2.3, 1.9, m.accent],
    ]),
    coiled_gauges: item(3.4, 2.4, false, [
      ['housing', 0.2, 0, 0.2, 2.4, 2.0, 2.2, 'iron_flue'],
      ['dial', 0.5, 0.4, 0.1, 2.1, 1.7, 0.3, 'plaster_white'],
      ['coil', 2.4, 0, 0.5, 3.2, 1.4, 1.9, 'copper_block'],
    ]),
    terracotta_amphora: item(2.8, 2.8, false, [
      ['body', 0.3, 0, 0.3, 2.5, 3.0, 2.5, 'terracotta'],
      ['neck', 0.8, 3.0, 0.8, 2.0, 4.0, 2.0, 'red_terracotta'],
      ['ear_l', 0.1, 1.8, 1.0, 0.4, 3.2, 1.8, 'red_terracotta'],
      ['ear_r', 2.4, 1.8, 1.0, 2.7, 3.2, 1.8, 'red_terracotta'],
    ]),
    incense_brazier: item(2.6, 2.6, true, [
      ['stand', 0.3, 0, 0.3, 2.3, 1.2, 2.3, 'gold_block'],
      ['bowl', 0.1, 1.2, 0.1, 2.5, 2.2, 2.5, 'copper_block'],
      ['ember', 0.6, 2.2, 0.6, 2.0, 2.9, 2.0, 'hearth_ember', 'emissive', m.emberColor],
    ]),
  };
  return map[kind] ?? map.incense_brazier!;
};

const craftClutterItem = (kind: ClutterKind, m: StyleMaterials): ClutterItemSpec | null => {
  const map: Partial<Record<ClutterKind, ClutterItemSpec>> = {
    trencher_plate: item(3.6, 3.6, false, [
      ['trencher', 0.2, 0, 0.2, 3.4, 0.6, 3.4, m.wood],
      ['food', 0.8, 0.6, 0.8, 2.8, 1.4, 2.8, 'terracotta'],
      ['knife', 3.0, 0, 0.6, 3.5, 0.4, 3.0, m.metal],
    ]),
    tankard: item(2.4, 2.4, false, [
      ['mug', 0.3, 0, 0.3, 1.9, 2.8, 1.9, m.trim],
      ['band', 0.25, 0.9, 0.25, 1.95, 1.4, 1.95, m.metal],
      ['handle', 1.9, 0.7, 0.8, 2.35, 2.2, 1.4, m.metal],
    ]),
    bread_loaf: item(3.8, 2.6, false, [
      ['board', 0.1, 0, 0.1, 3.7, 0.45, 2.5, m.darkWood],
      ['loaf', 0.5, 0.45, 0.4, 2.7, 1.9, 2.1, 'oak_planks'],
      ['slice', 2.8, 0.45, 0.5, 3.4, 1.6, 2.0, 'plaster_cream'],
    ]),
    ledger_coins: item(4.0, 3.0, false, [
      ['ledger', 0.1, 0, 0.2, 2.7, 0.8, 2.8, m.darkWood],
      ['pages', 0.3, 0.8, 0.4, 2.5, 1.0, 2.6, 'plaster_cream'],
      ['coins_a', 3.0, 0, 0.6, 3.8, 1.2, 1.4, 'gold_block'],
      ['coins_b', 3.1, 0, 1.7, 3.9, 0.7, 2.5, 'gold_block'],
    ]),
    cutting_board: item(4.2, 3.0, false, [
      ['board', 0.1, 0, 0.1, 4.1, 0.6, 2.9, m.wood],
      ['cleaver', 2.4, 0.6, 0.5, 3.8, 0.9, 2.2, m.metal],
      ['herbs', 0.5, 0.6, 0.6, 2.0, 1.5, 2.2, 'leaves'],
    ]),
    smithy_tools: item(4.2, 2.8, false, [
      ['tongs_a', 0.2, 0, 0.4, 3.8, 0.7, 1.1, m.metal],
      ['hammer_h', 0.4, 0, 1.6, 3.2, 0.6, 2.2, m.darkWood],
      ['hammer_hd', 2.6, 0, 1.2, 3.9, 1.3, 2.6, m.metal],
    ]),
    iron_ingots: item(3.6, 2.8, false, [
      ['ingot_a', 0.2, 0, 0.2, 3.4, 1.0, 1.3, 'iron_block'],
      ['ingot_b', 0.2, 0, 1.5, 3.4, 1.0, 2.6, 'iron_block'],
      ['ingot_c', 0.6, 1.0, 0.8, 3.0, 1.9, 2.0, 'iron_flue'],
    ]),
    water_jug: item(2.6, 2.6, false, [
      ['jug', 0.3, 0, 0.3, 2.3, 2.6, 2.3, 'plaster_cream'],
      ['lip', 0.7, 2.6, 0.7, 1.9, 3.5, 1.9, 'terracotta'],
    ]),
    parchment_ink: item(4.0, 3.0, false, [
      ['parchment', 0.1, 0, 0.2, 2.8, 0.35, 2.8, 'plaster_cream'],
      ['inkwell', 3.0, 0, 1.4, 3.9, 1.2, 2.3, m.metal],
      ['quill', 3.2, 1.2, 1.6, 3.7, 3.2, 2.1, 'plaster_white'],
    ]),
    spice_jars: item(3.6, 2.2, false, [
      ['jar_a', 0.2, 0, 0.3, 1.4, 2.0, 1.5, 'terracotta'],
      ['jar_b', 1.6, 0, 0.3, 2.6, 1.8, 1.4, 'plaster_cream'],
      ['jar_c', 2.7, 0, 0.4, 3.5, 2.2, 1.5, 'copper_block'],
    ]),
  };
  return map[kind] ?? null;
};

const shopClutterItem = (kind: ClutterKind, m: StyleMaterials): ClutterItemSpec | null => {
  if (kind === 'brass_scales') {
    return item(4.2, 2.4, false, [
      ['base', 1.3, 0, 0.5, 2.9, 0.6, 1.9, 'gold_block'],
      ['pillar', 1.8, 0.6, 0.9, 2.4, 3.6, 1.5, 'gold_block'],
      ['beam', 0.3, 3.2, 1.0, 3.9, 3.7, 1.4, 'gold_block'],
      ['pan_l', 0.1, 1.4, 0.5, 1.3, 1.9, 1.9, 'copper_block'],
      ['pan_r', 2.9, 1.6, 0.5, 4.1, 2.1, 1.9, 'copper_block'],
    ]);
  }
  if (kind === 'craft_wares') {
    return item(4.0, 2.8, false, [
      ['bolt', 0.2, 0, 0.3, 2.2, 1.5, 2.5, m.fabric],
      ['pot_a', 2.5, 0, 0.3, 3.8, 2.6, 1.6, 'terracotta'],
      ['pot_b', 2.5, 0, 1.8, 3.7, 2.0, 2.7, 'plaster_cream'],
    ]);
  }
  return null;
};

export const resolveClutterItem = (kind: ClutterKind, mat: StyleMaterials): ClutterItemSpec =>
  craftClutterItem(kind, mat) ??
  shopClutterItem(kind, mat) ??
  warmClutterItem(kind, mat) ??
  zenClutterItem(kind, mat) ??
  modernClutterItem(kind, mat) ??
  scifiClutterItem(kind, mat) ??
  forgeClutterItem(kind, mat);
