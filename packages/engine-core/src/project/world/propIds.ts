/**
 * Canonical `WorldPropAsset` identifiers shared between workspace closure discovery and
 * `WORLD_PROP_CATALOG`. Each ID selects a compiled `.ashfox` model or model family.
 */
export const WORLD_PROP_IDS = [
  'village_well',
  'village_fountain',
  'village_hearth',
  'market_stall',
  'stall_cloth',
  'stall_bakery',
  'notice_board',
  'village_lantern',
  'wall_lantern',
  'town_signpost',
  'war_banner',
  'alarm_bell',
  'goblin_war_totem',
  'village_bench',
  'village_crates',
  'village_barrels',
  'village_cart',
  'village_garden',
  'village_woodpile',
  'village_hay',
  'village_trough',
  'village_coal',
  'village_anvil',
  'village_sign',
  'sign_tavern',
  'sign_forge',
  'sign_shop',
  'herb_pots',
  'laundry_line',
  'wheelbarrow',
  'hitching_rail',
  'barrel_stack',
  'grain_sacks',
  'split_firewood',
  'stone_planter',
  'flower_trough',
  'wall_ivy',
  'wall_moss',
  'wall_weeds',
  'kerb_stone',
  'eave_lantern',
  'bunting_short',
  'bunting_long',
  'laundry_span',
  'village_fence',
  'village_wall',
  'village_gate',
  'crop_grain',
  'crop_greens',
  'modern_streetlight',
  'modern_bench',
  'modern_planter',
  'modern_bollard',
  'traffic_signal',
  'bus_shelter',
  'vending_machine',
  'urban_trash_bin',
  'cafe_table_set',
  'utility_pole',
  'utility_wire',
  'shop_awning',
  'neon_sign_vertical',
  'neon_sign_horizontal',
  'ac_outdoor_unit',
  'alley_pipes',
  'alley_dumpster',
  'parked_sedan',
  'parked_van',
  'delivery_scooter',
] as const;

export type WorldPropAsset = (typeof WORLD_PROP_IDS)[number];

const WORLD_PROP_ID_SET: ReadonlySet<string> = new Set<string>(WORLD_PROP_IDS);

export const isWorldPropAsset = (asset: string): asset is WorldPropAsset =>
  WORLD_PROP_ID_SET.has(asset);

/** Concrete model entry names share their catalog ID; sedan paint variants add a suffix. */
export const worldPropAssetOfModel = (id: string): WorldPropAsset | undefined =>
  isWorldPropAsset(id) ? id : id.startsWith('parked_sedan_') ? 'parked_sedan' : undefined;
