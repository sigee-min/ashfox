interface PropSpec {
  readonly kind: string;
  /** Ground half extents `[across, deep]` in the prop's own frame, front on +Z. */
  readonly half: readonly [number, number];
  readonly emitsLight?: true;
  /** Height that stops a walker, for pieces that stand alone in open paving. */
  readonly solidM?: number;
  /** Fixed to a wall above head height; it needs no ground of its own. */
  readonly hangs?: true;
  /** Low enough to step over or grown flat against a wall; it never blocks a walker. */
  readonly underfoot?: true;
}

const spec = (
  kind: string,
  halfWidth: number,
  halfDepth: number,
  extra: Pick<PropSpec, 'emitsLight' | 'solidM' | 'hangs' | 'underfoot'> = {},
): PropSpec => ({ kind, half: [halfWidth, halfDepth], ...extra });

export const BENCH_SEAT = { voxelM: 0.1, layer: 4 } as const;

const LIT = { emitsLight: true } as const;
const HANGS = { hangs: true } as const;
const UNDERFOOT = { underfoot: true } as const;

/**
 * Every world prop the exporter can draw, with the ground it stands on. Ids that match an authored
 * showcase model (`town_signpost`, `wall_lantern`, `war_banner`, ...) keep that model's name, so a
 * runtime can swap the baked voxels for the full model.
 */
export const WORLD_PROP_CATALOG = {
  village_well: spec('well', 1.1, 0.9, { solidM: 1.1 }),
  village_fountain: spec('fountain', 1.3, 1.3, { solidM: 1.2 }),
  village_hearth: spec('hearth', 0.9, 0.9, { ...LIT, solidM: 0.6 }),
  market_stall: spec('market_stall', 1.1, 0.75, { solidM: 1.1 }),
  stall_cloth: spec('market_stall', 1.1, 0.75, { solidM: 1.1 }),
  stall_bakery: spec('market_stall', 1.1, 0.75, { solidM: 1.1 }),
  notice_board: spec('notice_board', 0.9, 0.3, { solidM: 1.8 }),
  village_lantern: spec('lantern', 0.3, 0.3, LIT),
  wall_lantern: spec('yard_lamp', 0.25, 0.25, LIT),
  town_signpost: spec('signpost', 0.75, 0.2),
  war_banner: spec('banner', 0.7, 0.2),
  alarm_bell: spec('bell', 1, 0.75),
  goblin_war_totem: spec('totem', 0.85, 0.6, { solidM: 3 }),
  village_bench: spec('bench', 0.7, 0.35),
  village_crates: spec('crates', 0.6, 0.45),
  village_barrels: spec('barrels', 0.7, 0.35),
  village_cart: spec('cart', 1.2, 0.8),
  village_garden: spec('garden', 1.2, 0.8),
  village_woodpile: spec('woodpile', 0.9, 0.35),
  village_hay: spec('hay', 0.8, 0.7),
  village_trough: spec('trough', 0.8, 0.35),
  village_coal: spec('coal_pile', 0.8, 0.6),
  village_anvil: spec('anvil', 0.8, 0.5),
  village_sign: spec('shop_sign', 0.45, 0.2),
  sign_tavern: spec('shop_sign', 0.15, 0.5, HANGS),
  sign_forge: spec('shop_sign', 0.15, 0.5, HANGS),
  sign_shop: spec('shop_sign', 0.15, 0.5, HANGS),
  herb_pots: spec('herb_pots', 0.4, 0.2),
  laundry_line: spec('laundry', 1.5, 0.2),
  wheelbarrow: spec('wheelbarrow', 0.4, 0.75),
  hitching_rail: spec('hitching_rail', 0.9, 0.2),
  barrel_stack: spec('barrels', 0.65, 0.35),
  grain_sacks: spec('sacks', 0.6, 0.35),
  split_firewood: spec('firewood', 0.65, 0.25),
  stone_planter: spec('planter', 0.7, 0.3),
  flower_trough: spec('planter', 0.65, 0.2),
  wall_ivy: spec('ivy', 0.65, 0.1, UNDERFOOT),
  wall_moss: spec('weeds', 0.5, 0.2, UNDERFOOT),
  wall_weeds: spec('weeds', 0.45, 0.2, UNDERFOOT),
  kerb_stone: spec('kerb', 0.5, 0.15, UNDERFOOT),
  eave_lantern: spec('eave_lantern', 0.2, 0.4, { ...LIT, ...HANGS }),
  bunting_short: spec('bunting', 2.5, 0.1, HANGS),
  bunting_long: spec('bunting', 4.5, 0.1, HANGS),
  laundry_span: spec('alley_laundry', 2.75, 0.1, HANGS),
  village_fence: spec('fence', 0.75, 0.1),
  village_wall: spec('fence', 0.75, 0.2),
  village_gate: spec('gate', 0.75, 0.12),
  crop_grain: spec('crop', 1, 1),
  crop_greens: spec('crop', 1, 1),
  modern_streetlight: spec('lantern', 0.3, 0.3, LIT),
  modern_bench: spec('bench', 0.7, 0.35),
  modern_planter: spec('planter', 0.6, 0.6),
  modern_bollard: spec('bollard', 0.2, 0.2, LIT),
} as const satisfies Readonly<Record<string, PropSpec>>;

export type WorldPropAsset = keyof typeof WORLD_PROP_CATALOG;

export const isWorldPropAsset = (asset: string): asset is WorldPropAsset =>
  Object.hasOwn(WORLD_PROP_CATALOG, asset);

export const propSpecOf = (asset: WorldPropAsset): PropSpec => WORLD_PROP_CATALOG[asset];
