import { FNV1A_OFFSET, fnv1a32 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRenderLayer,
  type StyleDnaArch,
  type StyleDnaMood,
  type SubVoxelBoxIR,
} from './contract';
import { DEFAULT_MOOD_BY_ARCH } from './styleDna';
import { effectivePropYaw, propBoxRotation16 } from './zoneRect';

interface MoodEmissivePalette {
  readonly lamp: string;
  readonly strip: string;
  readonly ember: string;
  readonly emberCore: string;
}

const MOOD_EMISSIVE_PACKED: Readonly<Record<StyleDnaMood, string>> = {
  warm_hearth: '#ff9d3b|#ffbe6b|#ff5a14|#ffe680',
  zen_daylight: '#ffe194|#fff0c2|#ff6e24|#ffeb99',
  minimal_bright: '#fff1d0|#e8f4ff|#ff7b29|#fff0a8',
  cyber_neon: '#2de2ff|#4ce8ff|#28c7ff|#a6f6ff',
  arcane_dusk: '#b97aff|#9b5eff|#d94eff|#f0b8ff',
  sunbaked_ochre: '#ffa834|#ffd070|#ff6518|#ffe07d',
};

const MOOD_PALETTES = Object.fromEntries(
  (Object.entries(MOOD_EMISSIVE_PACKED) as [StyleDnaMood, string][]).map(([k, v]) => {
    const [lamp = '', strip = '', ember = '', emberCore = ''] = v.split('|');
    return [k, { lamp, strip, ember, emberCore }];
  }),
) as Readonly<Record<StyleDnaMood, MoodEmissivePalette>>;

/** Resolves calibrated emissive accent colors for sconces, lamps, strip lights, and hearth embers. */
export const moodEmissivePalette = (mood: StyleDnaMood): MoodEmissivePalette => MOOD_PALETTES[mood];

export interface StyleMaterials {
  readonly wood: string;
  readonly darkWood: string;
  readonly trim: string;
  readonly metal: string;
  readonly stone: string;
  readonly fabric: string;
  readonly accent: string;
  readonly emissiveColor: string;
  readonly emberColor: string;
  readonly emberCoreColor: string;
}

export interface JoinEdges {
  readonly left: boolean;
  readonly right: boolean;
  readonly front: boolean;
  readonly back: boolean;
}

export const NO_JOINS: JoinEdges = {
  left: false,
  right: false,
  front: false,
  back: false,
};

const STYLE_PACKED: Readonly<Record<StyleDnaArch, string>> = {
  rustic:
    'oak_planks|spruce_planks|timber_trim|iron_flue|cobblestone|carpet_red|gold_block|#ff8a2b',
  japanese:
    'birch_planks|dark_oak_planks|timber_trim|iron_flue|smooth_stone|carpet_moss|plaster_cream|#ffd984',
  modern:
    'birch_planks|dark_oak_planks|plaster_white|iron_flue|smooth_stone|carpet_blue|iron_block|#7ae4ff',
  scifi:
    'iron_block|deepslate_tiles|iron_flue|iron_flue|deepslate_bricks|carpet_blue|stained_glass|#2de2ff',
  gothic:
    'dark_oak_planks|spruce_planks|timber_trim|iron_flue|deepslate_bricks|carpet_red|gold_block|#b566ff',
  desert: 'terracotta|oak_planks|plaster_cream|gold_block|terracotta|carpet_red|gold_block|#ffa834',
  industrial:
    'spruce_planks|deepslate_tiles|iron_flue|iron_flue|bricks|carpet_moss|iron_block|#ff7a24',
  nordic:
    'birch_planks|oak_planks|plaster_white|iron_flue|stone_bricks|carpet_blue|plaster_cream|#ffe09e',
};

const parseStyle = (packed: string, arch: StyleDnaArch): StyleMaterials => {
  const [w, d, t, m, s, f, a, e] = packed.split('|');
  const moodPal = MOOD_PALETTES[DEFAULT_MOOD_BY_ARCH[arch]];
  return {
    wood: w!,
    darkWood: d!,
    trim: t!,
    metal: m!,
    stone: s!,
    fabric: f!,
    accent: a!,
    emissiveColor: e!,
    emberColor: moodPal.ember,
    emberCoreColor: moodPal.emberCore,
  };
};

const STYLE_MATERIALS = Object.fromEntries(
  (Object.entries(STYLE_PACKED) as [StyleDnaArch, string][]).map(([k, v]) => [k, parseStyle(v, k)]),
) as Readonly<Record<StyleDnaArch, StyleMaterials>>;

/** Resolves theme materials with optional mood-driven emissive colors. */
export const materialsForStyle = (arch: StyleDnaArch, mood?: StyleDnaMood): StyleMaterials => {
  const base = STYLE_MATERIALS[arch];
  if (!mood) return base;
  const mp = MOOD_PALETTES[mood];
  return {
    ...base,
    emissiveColor: mp.lamp,
    emberColor: mp.ember,
    emberCoreColor: mp.emberCore,
  };
};

/** Deterministic 32-bit FNV-1a hash normalized to [0, 1). */
export const hashSeed01 = (seed: number, salt: string): number =>
  fnv1a32(salt, (FNV1A_OFFSET ^ (seed | 0)) >>> 0) / 4294967296;

export const signedSeed = (seed: number, salt: string): number => hashSeed01(seed, salt) * 2 - 1;

export interface LocalBoxDraft {
  readonly tag: string;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly tile: string;
  readonly layer?: InteriorRenderLayer;
  readonly colorTint?: string;
}

/** Draft boxes and the local Y of their designated support surface. */
export interface LocalPropGeometry {
  readonly boxes: readonly LocalBoxDraft[];
  readonly surfaceY16: number;
}

export const box16 = (
  tag: string,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  tile: string,
  layer: InteriorRenderLayer = 'opaque',
  colorTint?: string,
): LocalBoxDraft => ({
  tag,
  from: [x0, y0, z0],
  to: [x1, y1, z1],
  tile,
  layer,
  ...(colorTint ? { colorTint } : {}),
});

/** Authored placement dimensions remain the pose envelope even for shallower geometry. */
export const authoredPropSizeB = (spec: InteriorPropSpec): readonly [number, number] =>
  spec.size ?? [1, 1];

const rotatePt = ([x, y, z]: Vec3, w16: number, d16: number, facing: CardinalFacing): Vec3 => {
  if (facing === 'east') return [d16 - z, y, x];
  if (facing === 'south') return [w16 - x, y, d16 - z];
  if (facing === 'west') return [z, y, w16 - x];
  return [x, y, z];
};

const MICRO_DETAIL_PREFIXES = [
  'bottle_',
  'hoop_',
  'mantle_',
  'kettle_',
  'hot_',
  'spigot',
  'mid_rail',
  'handle_',
] as const;
const isMicroDetailTag = (tag: string): boolean =>
  MICRO_DETAIL_PREFIXES.some((p) => tag.startsWith(p));

const resolveBoxPivot16 = (
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
): Vec3 => {
  const rotW = facing === 'east' || facing === 'west' ? d16 : w16;
  const rotD = facing === 'east' || facing === 'west' ? w16 : d16;
  return [origin16[0] + rotW / 2, origin16[1], origin16[2] + rotD / 2];
};

interface ResolvedPropPose {
  readonly origin16: Vec3;
  readonly pivot16: Vec3;
  readonly anchorPos: Vec3;
  readonly rotationYDeg: number;
}

/** Resolves a prop's post-translation 1/16 origin, geometry pivot, and block-space hook anchor. */
export const resolvePropPose = (
  baseAt: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
  offsetX16: number,
  offsetZ16: number,
  rotationYDeg: number,
): ResolvedPropPose => {
  const origin16: Vec3 = [
    baseAt[0] * SUBVOXEL_UNITS_PER_BLOCK + offsetX16,
    baseAt[1] * SUBVOXEL_UNITS_PER_BLOCK,
    baseAt[2] * SUBVOXEL_UNITS_PER_BLOCK + offsetZ16,
  ];
  const pivot16 = resolveBoxPivot16(origin16, w16, d16, facing);
  return {
    origin16,
    pivot16,
    anchorPos: [
      pivot16[0] / SUBVOXEL_UNITS_PER_BLOCK,
      pivot16[1] / SUBVOXEL_UNITS_PER_BLOCK,
      pivot16[2] / SUBVOXEL_UNITS_PER_BLOCK,
    ],
    rotationYDeg: effectivePropYaw(rotationYDeg),
  };
};

/** Applies the same authored cardinal frame to geometry and footprint boxes. */
export const orientLocalBox16 = (
  from: Vec3,
  to: Vec3,
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
): { readonly from_16: Vec3; readonly to_16: Vec3 } => {
  const a = rotatePt(from, w16, d16, facing);
  const c = rotatePt(to, w16, d16, facing);
  return {
    from_16: [
      origin16[0] + Math.min(a[0], c[0]),
      origin16[1] + Math.min(a[1], c[1]),
      origin16[2] + Math.min(a[2], c[2]),
    ],
    to_16: [
      origin16[0] + Math.max(a[0], c[0]),
      origin16[1] + Math.max(a[1], c[1]),
      origin16[2] + Math.max(a[2], c[2]),
    ],
  };
};

export const finalizeLocalBoxes = (
  id: string,
  drafts: readonly LocalBoxDraft[],
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
  rotationYDeg = 0,
  zoneId?: string,
): readonly SubVoxelBoxIR[] => {
  const rotation = propBoxRotation16(resolveBoxPivot16(origin16, w16, d16, facing), rotationYDeg);
  return drafts.map((b, idx) => {
    const bounds = orientLocalBox16(b.from, b.to, origin16, w16, d16, facing);
    return {
      id: `${id}:${b.tag}:${idx}`,
      ...bounds,
      tile_id: b.tile,
      layer: b.layer ?? 'opaque',
      ...(b.colorTint ? { color_tint: b.colorTint } : {}),
      ...rotation,
      ...(bounds.from_16[1] === origin16[1] ? { contact_ao: 0.7 } : {}),
      semantic_tag: isMicroDetailTag(b.tag) ? `clutter:${b.tag}` : `prop:${b.tag}`,
      ...(zoneId ? { zone_id: zoneId } : {}),
    };
  });
};

export type BoxRow = Parameters<typeof box16>;
export const toBoxes = (rows: readonly BoxRow[]): LocalBoxDraft[] => rows.map((r) => box16(...r));

const tableStyleDims = (isLow: boolean, style: StyleDnaArch, mat: StyleMaterials) => {
  const metalLeg = style === 'modern' || style === 'scifi';
  return {
    h: isLow ? 8 : 16,
    topThick: isLow ? 1.5 : 2.5,
    legTile: metalLeg ? mat.metal : mat.trim,
    legW: isLow ? 2 : style === 'modern' ? 1.5 : 2.5,
    inset: isLow ? 2 : 1.5,
  };
};

const tableCornerRows = (
  w16: number,
  d16: number,
  joins: JoinEdges,
  inset: number,
  legW: number,
  legTop: number,
  legTile: string,
  metal: string,
): BoxRow[] => {
  const corners: readonly [boolean, number, number][] = [
    [!joins.left && !joins.front, inset, inset],
    [!joins.right && !joins.front, w16 - inset - legW, inset],
    [!joins.left && !joins.back, inset, d16 - inset - legW],
    [!joins.right && !joins.back, w16 - inset - legW, d16 - inset - legW],
  ];
  const taperY = Math.min(legTop - 1, Math.max(2.5, legTop * 0.62));
  const rows: BoxRow[] = [];
  for (const [place, lx, lz] of corners) {
    if (!place) continue;
    rows.push(
      ['foot', lx + 0.15, 0, lz + 0.15, lx + legW - 0.15, 1.1, lz + legW - 0.15, metal],
      ['leg', lx + 0.1, 1.1, lz + 0.1, lx + legW - 0.1, taperY, lz + legW - 0.1, legTile],
      [
        'leg_taper',
        lx - 0.15,
        taperY,
        lz - 0.15,
        lx + legW + 0.15,
        legTop,
        lz + legW + 0.15,
        legTile,
      ],
    );
  }
  return rows;
};

const tableApronRows = (
  w16: number,
  d16: number,
  joins: JoinEdges,
  apronY0: number,
  apronY1: number,
  tile: string,
): BoxRow[] => {
  const [ax0, ax1] = [joins.left ? 0 : 1.4, joins.right ? w16 : w16 - 1.4];
  const [az0, az1] = [joins.front ? 0 : 1.4, joins.back ? d16 : d16 - 1.4];
  const rows: BoxRow[] = [
    ['apron', ax0 + 0.4, apronY0 + 0.4, az0 + 0.4, ax1 - 0.4, apronY1, az1 - 0.4, tile],
  ];
  if (!joins.front) rows.push(['apron_n', ax0, apronY0, az0, ax1, apronY1, az0 + 0.7, tile]);
  if (!joins.back) rows.push(['apron_s', ax0, apronY0, az1 - 0.7, ax1, apronY1, az1, tile]);
  if (!joins.left) rows.push(['apron_w', ax0, apronY0, az0, ax0 + 0.7, apronY1, az1, tile]);
  if (!joins.right) rows.push(['apron_e', ax1 - 0.7, apronY0, az0, ax1, apronY1, az1, tile]);
  return rows;
};

const tableStretcherRows = (
  w16: number,
  d16: number,
  inset: number,
  legW: number,
  darkWood: string,
): BoxRow[] => {
  const sy = 2.6;
  const [z0, z1] = [inset + legW, d16 - inset - legW];
  return [
    ['stretcher_l', inset + 0.4, sy, z0, inset + legW - 0.4, sy + 1.1, z1, darkWood],
    ['stretcher_r', w16 - inset - legW + 0.4, sy, z0, w16 - inset - 0.4, sy + 1.1, z1, darkWood],
    ['stretcher_mid', z0, sy + 0.1, d16 / 2 - 0.5, w16 - z0, sy + 1.0, d16 / 2 + 0.5, darkWood],
  ];
};

export const buildTableBoxes = (
  w16: number,
  d16: number,
  mat: StyleMaterials,
  joins: JoinEdges,
  isLow: boolean,
  style: StyleDnaArch,
): readonly LocalBoxDraft[] => {
  const { h, topThick, legTile, legW, inset } = tableStyleDims(isLow, style, mat);
  const [lx0, lx1] = [joins.left ? 0 : 0.6, joins.right ? w16 : w16 - 0.6];
  const [lz0, lz1] = [joins.front ? 0 : 0.6, joins.back ? d16 : d16 - 0.6];
  const apronY0 = h - topThick - 1.9;
  const apronY1 = h - topThick - 0.3;
  const rows: BoxRow[] = [
    ['top', 0, h - topThick + 0.6, 0, w16, h, d16, mat.wood],
    ['sub_top', lx0, h - topThick - 0.3, lz0, lx1, h - topThick + 0.6, lz1, mat.darkWood],
    ...tableApronRows(w16, d16, joins, apronY0, apronY1, mat.darkWood),
    ...tableCornerRows(w16, d16, joins, inset, legW, apronY0, legTile, mat.metal),
  ];
  if (!isLow && !joins.left && !joins.right && !joins.front && !joins.back) {
    rows.push(...tableStretcherRows(w16, d16, inset, legW, mat.darkWood));
  }
  if (!isLow && style === 'scifi' && !joins.front) {
    rows.push([
      'trim_glow',
      1,
      h - topThick,
      0,
      w16 - 1,
      h - topThick + 0.5,
      0.5,
      'stained_glass',
      'emissive',
      mat.emissiveColor,
    ]);
  }
  return toBoxes(rows);
};

export const buildCounterBoxes = (
  w16: number,
  d16: number,
  mat: StyleMaterials,
  isL: boolean,
  style: StyleDnaArch,
): readonly LocalBoxDraft[] => {
  const rows: BoxRow[] = [
    ['toe_kick', 1.4, 0, 2.4, w16 - 1.4, 2, 15, mat.darkWood],
    ['body', 0.8, 2, 1.8, w16 - 0.8, 12.2, 15.2, mat.darkWood],
    ['panel_l', 1.0, 2.2, 1.1, 2.6, 12.0, 1.8, mat.trim],
    ['panel_r', w16 - 2.6, 2.2, 1.1, w16 - 1.0, 12.0, 1.8, mat.trim],
    ['handle_l', 4.0, 9.2, 0.9, 6.8, 10.0, 1.8, mat.metal],
    ['handle_r', w16 - 6.8, 9.2, 0.9, w16 - 4.0, 10.0, 1.8, mat.metal],
    ['top', 0, 12.2, 0, w16, 14, 16, mat.wood],
  ];
  if (isL && d16 > 16) {
    rows.push(
      ['l_toe', 1.4, 0, 15, 15, 2, d16 - 1.4, mat.darkWood],
      ['l_body', 0.8, 2, 15.2, 15.2, 12.2, d16 - 0.8, mat.darkWood],
      ['l_top', 0, 12.2, 16, 16, 14, d16, mat.wood],
    );
  }
  if (style === 'rustic' || style === 'industrial') {
    rows.push(['footrail', 0, 2.5, 0.2, w16, 3.5, 1.1, mat.metal]);
  } else if (style === 'scifi' || style === 'modern' || style === 'nordic') {
    rows.push([
      'under_led',
      1,
      11.4,
      0.3,
      w16 - 1,
      12.1,
      0.9,
      'stained_glass',
      'emissive',
      mat.emissiveColor,
    ]);
  }
  return toBoxes(rows);
};

const sofaSideRows = (
  side: 'l' | 'r',
  w16: number,
  mat: StyleMaterials,
  surfaceY16: number,
): BoxRow[] => {
  const [fx0, fx1] = side === 'l' ? [0.6, 2.2] : [w16 - 2.2, w16 - 0.6];
  const [ax0, ax1] = side === 'l' ? [0.2, 2.5] : [w16 - 2.5, w16 - 0.2];
  const [cx0, cx1] = side === 'l' ? [0, 2.8] : [w16 - 2.8, w16];
  const [px0, px1] = side === 'l' ? [2.6, 5.2] : [w16 - 5.2, w16 - 2.6];
  return [
    [`foot_f${side}`, fx0, 0, 2.4, fx1, 2, 4.0, mat.metal],
    [`foot_b${side}`, fx0, 0, 13.4, fx1, 2, 15.0, mat.metal],
    [`arm_${side}`, ax0, 2, 2.2, ax1, 9.8, 15.6, mat.darkWood],
    [`arm_pad_${side}`, ax0 + 0.1, 9.8, 2.0, ax1 - 0.1, 10.8, 15.8, mat.fabric],
    [`arm_cap_${side}`, cx0, 10.8, 1.8, cx1, 11.9, 16.0, mat.wood],
    [`throw_pillow_${side}`, px0, surfaceY16, 9.8, px1, 12.2, 12.4, mat.accent],
  ];
};

export const buildPewGeometry = (w16: number, mat: StyleMaterials): LocalPropGeometry => {
  const surfaceY16 = 9.2;
  const boxes = toBoxes([
    ['cheek_l', 0.4, 0, 2.2, 2.2, 18.2, 15.6, mat.darkWood],
    ['cheek_r', w16 - 2.2, 0, 2.2, w16 - 0.4, 18.2, 15.6, mat.darkWood],
    ['finial_l', 0.6, 18.2, 12.8, 2.0, 20.6, 15.2, mat.trim],
    ['finial_r', w16 - 2.0, 18.2, 12.8, w16 - 0.6, 20.6, 15.2, mat.trim],
    ['seat_plank', 2.2, 6.8, 3.4, w16 - 2.2, 8.4, 13.8, mat.wood],
    ['seat_cushion', 2.6, 8.4, 4.0, w16 - 2.6, surfaceY16, 13.0, mat.fabric],
    ['back_panel', 2.2, 7.0, 13.8, w16 - 2.2, 16.8, 15.4, mat.darkWood],
    ['back_rail', 2.0, 16.8, 13.4, w16 - 2.0, 18.2, 15.8, mat.trim],
    ['kneeler', 2.4, 1.4, 1.0, w16 - 2.4, 2.8, 3.4, mat.wood],
    ['book_ledge', 2.4, 12.6, 15.4, w16 - 2.4, 13.6, 16.0, mat.wood],
  ]);
  return { boxes, surfaceY16 };
};

export const buildSofaGeometry = (
  w16: number,
  mat: StyleMaterials,
  joins: JoinEdges,
): LocalPropGeometry => {
  const surfaceY16 = 8.5;
  const [x0, x1] = [joins.left ? 0 : 2.5, joins.right ? w16 : w16 - 2.5];
  const mid = (x0 + x1) * 0.5;
  const rows: BoxRow[] = [
    ['base', x0, 2, 2, x1, 5.5, 15.5, mat.darkWood],
    ['base_trim', x0, 5.0, 1.8, x1, 5.6, 2.3, mat.trim],
    ['cushion_l', x0, 5.5, 2.1, mid - 0.15, surfaceY16, 12.4, mat.fabric],
    ['cushion_r', mid + 0.15, 5.5, 2.1, x1, surfaceY16, 12.4, mat.fabric],
    ['back_pad', x0 + 0.2, surfaceY16, 12.0, mid - 0.2, 14.3, 14.5, mat.fabric],
    ['back_pad_r', mid + 0.2, surfaceY16, 12.0, x1 - 0.2, 14.3, 14.5, mat.fabric],
    ['back', x0, 5.5, 14.5, x1, 15.5, 16.0, mat.darkWood],
    ['back_crest', x0, 15.5, 14.3, x1, 16.4, 16.0, mat.trim],
  ];
  if (!joins.left) rows.push(...sofaSideRows('l', w16, mat, surfaceY16));
  if (!joins.right) rows.push(...sofaSideRows('r', w16, mat, surfaceY16));
  return { boxes: toBoxes(rows), surfaceY16 };
};
