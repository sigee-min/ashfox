import type { PlacementGeometry } from '../placementShape';
import { METALWORK_ACTIVITY, type ResidentPursuit } from './lifeTypes';
import { TREE_SCALE_TIERS } from '../treeCatalog';
import { isWorldPropAsset, type WorldPropAsset } from '../../../project/world/propIds';

interface PropSpec {
  readonly geometry?: PlacementGeometry;
  readonly pursuit?: ResidentPursuit;
  readonly kind: string;
  /** Ground half extents `[across, deep]` in the prop's own frame, front on +Z. */
  readonly half: readonly [number, number];
  readonly emitsLight?: true;
  /** The elevated fixture envelope also occupies street-tree crown height. */
  readonly blocksCrown?: true;
  /** Compiled structure ID and height for a project-defined fixture. */
  readonly structure?: { readonly id: string; readonly heightM: number };
  /** Height that stops a walker, for pieces that stand alone in open paving. */
  readonly solidM?: number;
  /** Fixed to a wall above head height; it needs no ground of its own. */
  readonly hangs?: true;
  /** Vertical clearance envelope `[minY, maxY]` in metres above `levelY` for mounted/hanging props. */
  readonly mountHeightM?: readonly [number, number];
  /** Low enough to step over or grown flat against a wall; it never blocks a walker. */
  readonly underfoot?: true;
  /** True when the prop belongs in `modern_urban` settlements without era contamination. */
  readonly modernUrban?: true;
}

const spec = (
  kind: string,
  halfWidth: number,
  halfDepth: number,
  extra: Pick<
    PropSpec,
    | 'pursuit'
    | 'emitsLight'
    | 'blocksCrown'
    | 'solidM'
    | 'hangs'
    | 'mountHeightM'
    | 'underfoot'
    | 'modernUrban'
  > = {},
): PropSpec => ({ kind, half: [halfWidth, halfDepth], ...extra });

export const BENCH_SEAT = { voxelM: 0.1, layer: 4 } as const;

const ALL_SIDES = ['front', 'left', 'right', 'back'] as const;
const CHORE: ResidentPursuit = { groups: [], activity: 'chores', dwellS: 14, sides: ALL_SIDES };
const WATER: ResidentPursuit = {
  groups: ['water'],
  activity: 'draw_water',
  dwellS: 12,
  sides: ALL_SIDES,
};
const SHOPPING: ResidentPursuit = {
  groups: ['shopping'],
  activity: 'browse',
  dwellS: 15,
  sides: ['front', 'left', 'right'],
};
const REST: ResidentPursuit = {
  groups: ['rest', 'midday'],
  activity: 'sit',
  dwellS: 30,
  sides: ['front'],
  outward: true,
};
const LIT = { emitsLight: true } as const;
const HANGS = { hangs: true } as const;
const UNDERFOOT = { underfoot: true } as const;
const MODERN = { modernUrban: true } as const;

/**
 * Every world prop the exporter can draw, with the ground it stands on. Ids that match an authored
 * showcase model (`town_signpost`, `wall_lantern`, `war_banner`, ...) keep that model's name, so a
 * runtime can swap the baked voxels for the full model.
 */
export const WORLD_PROP_CATALOG = {
  village_well: spec('well', 1.1, 0.9, { solidM: 1.1, pursuit: WATER }),
  village_fountain: spec('fountain', 1.3, 1.3, {
    ...MODERN,
    solidM: 1.2,
    pursuit: { ...WATER, groups: ['water', 'morning'] },
  }),
  village_hearth: spec('hearth', 0.9, 0.9, { ...LIT, solidM: 0.6 }),
  market_stall: spec('market_stall', 1.1, 0.75, { solidM: 1.1, pursuit: SHOPPING }),
  stall_cloth: spec('market_stall', 1.1, 0.75, { solidM: 1.1, pursuit: SHOPPING }),
  stall_bakery: spec('market_stall', 1.1, 0.75, { solidM: 1.1, pursuit: SHOPPING }),
  notice_board: spec('notice_board', 0.9, 0.3, {
    solidM: 1.8,
    pursuit: { groups: ['notices'], activity: 'read_notices', dwellS: 10, sides: ['front'] },
  }),
  village_lantern: spec('lantern', 0.32, 0.58, LIT),
  wall_lantern: spec('yard_lamp', 0.25, 0.25, { ...LIT, mountHeightM: [1.5, 2.25] }),
  town_signpost: spec('signpost', 0.75, 0.2),
  war_banner: spec('banner', 0.7, 0.2),
  alarm_bell: spec('bell', 1, 0.75),
  goblin_war_totem: spec('totem', 0.85, 0.6, { solidM: 3 }),
  village_bench: spec('bench', 0.7, 0.35, { pursuit: REST }),
  village_crates: spec('crates', 0.6, 0.45, { pursuit: CHORE }),
  village_barrels: spec('barrels', 0.7, 0.35, { pursuit: CHORE }),
  village_cart: spec('cart', 1.2, 0.8),
  village_garden: spec('garden', 1.2, 0.8, { pursuit: CHORE }),
  village_woodpile: spec('woodpile', 0.9, 0.35, { pursuit: CHORE }),
  village_hay: spec('hay', 0.8, 0.7, { pursuit: CHORE }),
  village_trough: spec('trough', 0.8, 0.35, { pursuit: CHORE }),
  village_coal: spec('coal_pile', 0.8, 0.6, { pursuit: CHORE }),
  village_anvil: spec('anvil', 0.8, 0.5, {
    pursuit: { groups: [], activity: METALWORK_ACTIVITY, dwellS: 40, sides: ALL_SIDES },
  }),
  village_sign: spec('shop_sign', 0.45, 0.2),
  sign_tavern: spec('shop_sign', 0.15, 0.5, { ...HANGS, mountHeightM: [2.5, 3.3] }),
  sign_forge: spec('shop_sign', 0.15, 0.5, { ...HANGS, mountHeightM: [2.5, 3.3] }),
  sign_shop: spec('shop_sign', 0.15, 0.5, { ...HANGS, mountHeightM: [2.5, 3.3] }),
  herb_pots: spec('herb_pots', 0.4, 0.2),
  laundry_line: spec('laundry', 1.5, 0.2, { pursuit: CHORE }),
  wheelbarrow: spec('wheelbarrow', 0.4, 0.75),
  hitching_rail: spec('hitching_rail', 0.9, 0.2),
  barrel_stack: spec('barrels', 0.65, 0.35, { pursuit: CHORE }),
  grain_sacks: spec('sacks', 0.6, 0.35),
  split_firewood: spec('firewood', 0.65, 0.25),
  stone_planter: spec('planter', 0.7, 0.3),
  flower_trough: spec('planter', 0.65, 0.2),
  wall_ivy: spec('ivy', 0.65, 0.1, UNDERFOOT),
  wall_moss: spec('weeds', 0.5, 0.2, UNDERFOOT),
  wall_weeds: spec('weeds', 0.45, 0.2, UNDERFOOT),
  kerb_stone: spec('kerb', 0.5, 0.15, UNDERFOOT),
  eave_lantern: spec('eave_lantern', 0.2, 0.4, { ...LIT, ...HANGS, mountHeightM: [2.7, 3.4] }),
  bunting_short: spec('bunting', 2.5, 0.1, { ...HANGS, mountHeightM: [3.8, 4.6] }),
  bunting_long: spec('bunting', 4.5, 0.1, { ...HANGS, mountHeightM: [3.8, 4.6] }),
  laundry_span: spec('alley_laundry', 2.75, 0.1, { ...HANGS, mountHeightM: [3.7, 4.6] }),
  village_fence: spec('fence', 0.75, 0.1),
  village_wall: spec('fence', 0.75, 0.2),
  village_gate: spec('gate', 0.75, 0.12),
  crop_grain: spec('crop', 1, 1),
  crop_greens: spec('crop', 1, 1),
  modern_streetlight: spec('lantern', 0.32, 0.68, { ...LIT, ...MODERN, blocksCrown: true }),
  modern_bench: spec('bench', 0.7, 0.35, { ...MODERN, pursuit: REST }),
  modern_planter: spec('planter', 0.6, 0.6, MODERN),
  modern_bollard: spec('bollard', 0.2, 0.2, { ...LIT, ...MODERN }),
  traffic_signal: spec('traffic_signal', 0.4, 0.85, { ...MODERN, solidM: 4.0 }),
  bus_shelter: spec('bus_shelter', 1.45, 0.65, {
    ...MODERN,
    solidM: 2.5,
    pursuit: { groups: ['morning'], activity: 'watch', dwellS: 16, sides: ['front'] },
  }),
  vending_machine: spec('vending_machine', 0.55, 0.4, {
    ...LIT,
    ...MODERN,
    solidM: 1.9,
    pursuit: { groups: ['morning', 'midday'], activity: 'browse', dwellS: 10, sides: ['front'] },
  }),
  urban_trash_bin: spec('urban_trash_bin', 0.32, 0.32, { ...MODERN, solidM: 1.0 }),
  cafe_table_set: spec('cafe_table_set', 0.85, 0.85, {
    ...MODERN,
    solidM: 2.2,
    pursuit: { groups: ['midday'], activity: 'browse', dwellS: 18, sides: ALL_SIDES },
  }),
  utility_pole: spec('utility_pole', 0.8, 0.25, { ...MODERN, solidM: 5.4 }),
  utility_wire: spec('utility_wire', 2.94, 0.66, {
    ...MODERN,
    hangs: true,
    mountHeightM: [4.56, 5.04],
  }),
  shop_awning: spec('shop_awning', 1.15, 0.55, {
    ...MODERN,
    hangs: true,
    mountHeightM: [2.76, 3.36],
  }),
  neon_sign_vertical: spec('neon_sign', 0.2, 0.45, {
    ...LIT,
    ...MODERN,
    hangs: true,
    mountHeightM: [2.64, 4.51],
  }),
  neon_sign_horizontal: spec('neon_sign', 0.95, 0.25, {
    ...LIT,
    ...MODERN,
    hangs: true,
    mountHeightM: [2.86, 3.63],
  }),
  ac_outdoor_unit: spec('ac_outdoor_unit', 0.5, 0.3, { ...MODERN, solidM: 1.6 }),
  alley_pipes: spec('alley_pipes', 0.4, 0.22, { ...MODERN, solidM: 2.8 }),
  alley_dumpster: spec('alley_dumpster', 0.85, 0.55, { ...MODERN, solidM: 1.3 }),
  parked_sedan: spec('parked_vehicle', 0.88, 1.85, { ...MODERN, solidM: 1.45 }),
  parked_van: spec('parked_vehicle', 0.96, 2.1, { ...MODERN, solidM: 2.0 }),
  delivery_scooter: spec('parked_vehicle', 0.42, 0.85, { ...MODERN, solidM: 1.25 }),
} as const satisfies Readonly<Record<WorldPropAsset, PropSpec>>;

export { isWorldPropAsset, type WorldPropAsset };

export const propSpecOf = (asset: WorldPropAsset): PropSpec => WORLD_PROP_CATALOG[asset];

export type FixtureCatalog = typeof WORLD_PROP_CATALOG & Readonly<Record<string, PropSpec>>;
export const STANDARD_FIXTURES: FixtureCatalog = WORLD_PROP_CATALOG;

export const fixtureSpecOf = (fixtures: FixtureCatalog, asset: string): PropSpec | undefined =>
  Object.hasOwn(fixtures, asset) ? fixtures[asset] : undefined;

export const blocksStreetCrown = (spec: PropSpec, scale: number): boolean =>
  spec.blocksCrown === true ||
  (spec.structure?.heightM ?? 0) * scale > TREE_SCALE_TIERS.street.minClearanceM;
