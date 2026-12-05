import { clamp01 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type {
  InteriorPropKind,
  InteriorPropSpec,
  InteriorStorySpec,
  StyleDna,
  StyleDnaArch,
  SubVoxelBoxIR,
} from './contract';
import {
  box16,
  finalizeLocalBoxes,
  hashSeed01,
  materialsForStyle,
  signedSeed,
  toBoxes,
  type BoxRow,
  type LocalBoxDraft,
  type StyleMaterials,
} from './propsGeo';

interface ClutterItemSpec {
  readonly size: readonly [number, number];
  readonly emissive: boolean;
  readonly drafts: readonly LocalBoxDraft[];
}

interface SurfaceRect {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
  readonly allowEmissive: boolean;
}

interface PlacedRect {
  readonly x0: number;
  readonly z0: number;
  readonly x1: number;
  readonly z1: number;
}

const CLUTTER_PALETTES = {
  rustic: [
    'ceramic_pitcher',
    'wooden_bowl',
    'candle_stub',
    'stacked_tomes',
    'folded_linen',
    'herb_jar',
  ],
  nordic: [
    'wooden_bowl',
    'folded_linen',
    'candle_stub',
    'ceramic_pitcher',
    'stacked_tomes',
    'herb_jar',
  ],
  japanese: ['lacquer_tray', 'ceramic_vase', 'rolled_scroll', 'bonsai_dish', 'paper_lantern'],
  modern: ['minimal_books', 'coffee_carafe', 'desk_planter', 'table_lamp', 'photo_stand'],
  scifi: ['datapad', 'sample_canister', 'holo_puck', 'tool_tray', 'diag_beacon'],
  gothic: ['brass_candlestick', 'apothecary_vials', 'astrolabe', 'stacked_tomes', 'rolled_scroll'],
  industrial: ['coiled_gauges', 'tool_tray', 'coffee_carafe', 'candle_stub', 'minimal_books'],
  desert: [
    'terracotta_amphora',
    'incense_brazier',
    'rolled_scroll',
    'brass_candlestick',
    'wooden_bowl',
  ],
} as const satisfies Readonly<Record<StyleDnaArch, readonly string[]>>;

type ClutterKind = (typeof CLUTTER_PALETTES)[StyleDnaArch][number];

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

const resolveClutterItem = (kind: ClutterKind, mat: StyleMaterials): ClutterItemSpec =>
  warmClutterItem(kind, mat) ??
  zenClutterItem(kind, mat) ??
  modernClutterItem(kind, mat) ??
  scifiClutterItem(kind, mat) ??
  forgeClutterItem(kind, mat);

type RegionBuilder = (w16: number, d16: number, organic: number) => readonly SurfaceRect[];

const fullTop = (w16: number, d16: number): readonly SurfaceRect[] => [
  { x0: 1.5, x1: w16 - 1.5, z0: 1.5, z1: d16 - 1.5, allowEmissive: true },
];

const shelvingRegions = (
  w16: number,
  organic: number,
  isWallMount: boolean,
): readonly SurfaceRect[] => {
  if (isWallMount) return [{ x0: 1.5, x1: w16 - 1.5, z0: 9.6, z1: 14.8, allowEmissive: false }];
  if (w16 >= 20) return [{ x0: 9.0, x1: w16 - 1.5, z0: 9.6, z1: 14.8, allowEmissive: false }];
  return organic >= 0.35
    ? [{ x0: 1.2, x1: 3.8, z0: 9.6, z1: 14.8, allowEmissive: false }]
    : [{ x0: 2.0, x1: w16 - 2.0, z0: 9.6, z1: 14.8, allowEmissive: false }];
};

const terminalRegions: RegionBuilder = (w16) => {
  const kx0 = Math.max(3.0, w16 * 0.5 - 6.0);
  const kx1 = Math.min(w16 - 3.0, w16 * 0.5 + 6.0);
  return [
    { x0: 0.6, x1: kx0 - 0.5, z0: 2.0, z1: 8.8, allowEmissive: true },
    { x0: kx1 + 0.5, x1: w16 - 0.6, z0: 2.0, z1: 8.8, allowEmissive: false },
  ];
};

const SURFACE_REGION_MAP: Partial<Record<InteriorPropKind, RegionBuilder>> = {
  table: fullTop,
  tables: fullTop,
  dining_set: fullTop,
  low_table: fullTop,
  counter: (w16) => [{ x0: 1.5, x1: w16 - 1.5, z0: 1.5, z1: 14.5, allowEmissive: true }],
  l_counter: (w16, d16) => [
    { x0: 1.5, x1: w16 - 1.5, z0: 1.5, z1: 14.5, allowEmissive: true },
    ...(d16 > 18 ? [{ x0: 2.0, x1: 14.0, z0: 17.5, z1: d16 - 1.5, allowEmissive: false }] : []),
  ],
  nightstand: () => [
    { x0: 1.0, x1: 5.6, z0: 2.0, z1: 14.5, allowEmissive: false },
    { x0: 10.4, x1: 15.0, z0: 2.0, z1: 14.5, allowEmissive: false },
  ],
  cabinet: (w16) => [{ x0: 1.5, x1: w16 - 1.5, z0: 2.5, z1: 14.0, allowEmissive: true }],
  fireplace: (w16) => [{ x0: 1.2, x1: w16 - 1.2, z0: 2.0, z1: 5.6, allowEmissive: false }],
  terminal: terminalRegions,
  terminals: terminalRegions,
  console_terminal: terminalRegions,
};

const surfaceRegionsForProp = (
  spec: InteriorPropSpec,
  w16: number,
  d16: number,
  organic: number,
): readonly SurfaceRect[] =>
  spec.kind === 'shelving'
    ? shelvingRegions(w16, organic, spec.mount_on === 'wall')
    : (SURFACE_REGION_MAP[spec.kind]?.(w16, d16, organic) ?? []);

const overlapsAny = (r: PlacedRect, placed: readonly PlacedRect[]): boolean =>
  placed.some(
    (p) => r.x0 < p.x1 + 0.8 && r.x1 + 0.8 > p.x0 && r.z0 < p.z1 + 0.8 && r.z1 + 0.8 > p.z0,
  );

const applyClutterTransform = (
  boxes: readonly SubVoxelBoxIR[],
  propRotDeg: number,
  organic: number,
  seed: number,
  salt: string,
  itemKind: ClutterKind,
): readonly SubVoxelBoxIR[] => {
  const hasYaw = Math.abs(propRotDeg) > 0.01;
  let [minX, minY, minZ, maxX, maxZ] = [Infinity, Infinity, Infinity, -Infinity, -Infinity];
  for (const b of boxes) {
    minX = Math.min(minX, b.from_16[0]);
    minY = Math.min(minY, b.from_16[1]);
    minZ = Math.min(minZ, b.from_16[2]);
    maxX = Math.max(maxX, b.to_16[0]);
    maxZ = Math.max(maxZ, b.to_16[2]);
  }
  const microYaw =
    !hasYaw && organic > 0
      ? Math.round(signedSeed(seed, salt) * 14 * clamp01(organic) * 10) / 10
      : 0;
  const pivot: Vec3 = [(minX + maxX) * 0.5, minY, (minZ + maxZ) * 0.5];
  return boxes.map((b) => ({
    ...b,
    semantic_tag: `clutter:${itemKind}`,
    ...(b.from_16[1] <= minY + 0.01 ? { contact_ao: 0.45 } : {}),
    ...(!hasYaw && Math.abs(microYaw) > 0.05 ? { rotation_y_deg: microYaw, pivot_16: pivot } : {}),
  }));
};

const tryPlaceItemInRegion = (
  region: SurfaceRect,
  spec: ClutterItemSpec,
  placed: PlacedRect[],
  seed: number,
  salt: string,
): PlacedRect | null => {
  const [iw, id] = spec.size;
  const availW = region.x1 - region.x0 - iw;
  const availD = region.z1 - region.z0 - id;
  if (availW < 0 || availD < 0) return null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const ux = hashSeed01(seed, `${salt}:x:${attempt}`);
    const uz = hashSeed01(seed, `${salt}:z:${attempt}`);
    const x0 = Math.round((region.x0 + ux * availW) * 10) / 10;
    const z0 = Math.round((region.z0 + uz * availD) * 10) / 10;
    const rect: PlacedRect = { x0, z0, x1: x0 + iw, z1: z0 + id };
    if (!overlapsAny(rect, placed)) {
      placed.push(rect);
      return rect;
    }
  }
  return null;
};

const emitShiftedClutter = (
  spec: InteriorPropSpec,
  slot: number,
  kind: ClutterKind,
  clutterItem: ClutterItemSpec,
  rect: PlacedRect,
  relY: number,
  organic: number,
  seed: number,
): readonly SubVoxelBoxIR[] => {
  const [wB, dB] = spec.size ?? [1, 1];
  const [w16, d16] = [wB * 16, dB * 16];
  const origin16: Vec3 = [spec.at[0] * 16, spec.at[1] * 16, spec.at[2] * 16];
  const propRotDeg = spec.rotation_deg ?? 0;
  const shifted = clutterItem.drafts.map((d) =>
    box16(
      d.tag,
      d.from[0] + rect.x0,
      d.from[1] + relY,
      d.from[2] + rect.z0,
      d.to[0] + rect.x0,
      d.to[1] + relY,
      d.to[2] + rect.z0,
      d.tile,
      d.layer,
      d.colorTint,
    ),
  );
  const finalized = finalizeLocalBoxes(
    `${spec.id}:clutter_${slot}`,
    shifted,
    origin16,
    w16,
    d16,
    spec.facing,
    propRotDeg,
    spec.zone_id,
  );
  return applyClutterTransform(
    finalized,
    propRotDeg,
    organic,
    seed,
    `clutter_yaw:${spec.id}:${slot}`,
    kind,
  );
};

const emitPropClutter = (
  spec: InteriorPropSpec,
  surfaceY16: number,
  styleDna: StyleDna,
  seed: number,
  out: SubVoxelBoxIR[],
): void => {
  const arch = spec.style_override ?? styleDna.furn;
  const organic = clamp01(spec.organic_jitter ?? styleDna.organic);
  const [wB, dB] = spec.size ?? [1, 1];
  const regions = surfaceRegionsForProp(spec, wB * 16, dB * 16, organic);
  if (regions.length === 0) return;

  const mat = materialsForStyle(arch, styleDna.mood);
  const palette = CLUTTER_PALETTES[arch];
  const relY = surfaceY16 - spec.at[1] * 16;
  const target = Math.max(1, Math.min(4, Math.round(0.6 + wB * dB * (0.6 + organic * 1.1))));
  const placed: PlacedRect[] = [];
  let emitted = 0;
  let usedEmissive = false;

  for (let slot = 0; slot < target * 3 && emitted < target; slot += 1) {
    const region = regions[slot % regions.length]!;
    const pool = palette.filter((k) => {
      const it = resolveClutterItem(k, mat);
      return !it.emissive || (region.allowEmissive && !usedEmissive);
    });
    if (pool.length === 0) continue;
    const kind = pool[Math.floor(hashSeed01(seed, `clutter:${spec.id}:${slot}`) * pool.length)]!;
    const clutterItem = resolveClutterItem(kind, mat);
    const rect = tryPlaceItemInRegion(region, clutterItem, placed, seed, `${spec.id}:${slot}`);
    if (!rect) continue;
    if (clutterItem.emissive) usedEmissive = true;
    emitted += 1;
    out.push(...emitShiftedClutter(spec, slot, kind, clutterItem, rect, relY, organic, seed));
  }
};

/** Deterministically populates bare furniture surfaces with theme- and mood-calibrated sub-voxel clutter. */
export const compileRoomSurfaceClutter = (
  specs: readonly InteriorPropSpec[],
  surfaceYMap: ReadonlyMap<string, number>,
  stories: readonly InteriorStorySpec[],
  styleDna: StyleDna,
  seed: number,
): readonly SubVoxelBoxIR[] => {
  const occupiedTargets = new Set(stories.map((s) => s.on_target));
  const out: SubVoxelBoxIR[] = [];
  for (const spec of specs) {
    if (occupiedTargets.has(spec.id)) continue;
    const surfaceY = surfaceYMap.get(spec.id);
    if (surfaceY === undefined) continue;
    emitPropClutter(spec, surfaceY, styleDna, seed, out);
  }
  return out;
};
