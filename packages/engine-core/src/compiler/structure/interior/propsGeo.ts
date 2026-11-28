import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { InteriorRenderLayer, StyleDnaArch, SubVoxelBoxIR } from './contract';

export interface StyleMaterials {
  readonly wood: string;
  readonly darkWood: string;
  readonly trim: string;
  readonly metal: string;
  readonly stone: string;
  readonly fabric: string;
  readonly accent: string;
  readonly emissiveColor: string;
}

export interface JoinEdges {
  readonly left: boolean;
  readonly right: boolean;
  readonly front: boolean;
  readonly back: boolean;
}

export const NO_JOINS: JoinEdges = { left: false, right: false, front: false, back: false };

const STYLE_PACKED: Readonly<Record<StyleDnaArch, string>> = {
  rustic:
    'oak_planks|spruce_planks|timber_trim|iron_flue|cobblestone|carpet_red|gold_block|#ff8a2b',
  japanese:
    'birch_planks|dark_oak_planks|timber_trim|iron_flue|smooth_stone|carpet_moss|plaster_cream|#ffd984',
  modern:
    'birch_planks|dark_oak_planks|plaster_white|iron_flue|smooth_stone|carpet_blue|iron_block|#7ae4ff',
  scifi:
    'iron_block|deepslate_tiles|iron_flue|iron_flue|deepslate_bricks|carpet_blue|window_glow|#2de2ff',
  gothic:
    'dark_oak_planks|spruce_planks|timber_trim|iron_flue|deepslate_bricks|carpet_red|gold_block|#b566ff',
  desert: 'terracotta|oak_planks|plaster_cream|gold_block|terracotta|carpet_red|gold_block|#ffa834',
  industrial:
    'spruce_planks|deepslate_tiles|iron_flue|iron_flue|bricks|carpet_moss|iron_block|#ff7a24',
  nordic:
    'birch_planks|oak_planks|plaster_white|iron_flue|stone_bricks|carpet_blue|plaster_cream|#ffe09e',
};

const parseStyle = (packed: string): StyleMaterials => {
  const [w, d, t, m, s, f, a, e] = packed.split('|');
  return {
    wood: w!,
    darkWood: d!,
    trim: t!,
    metal: m!,
    stone: s!,
    fabric: f!,
    accent: a!,
    emissiveColor: e!,
  };
};

const STYLE_MATERIALS = Object.fromEntries(
  (Object.entries(STYLE_PACKED) as [StyleDnaArch, string][]).map(([k, v]) => [k, parseStyle(v)]),
) as Readonly<Record<StyleDnaArch, StyleMaterials>>;

export const materialsForStyle = (arch: StyleDnaArch): StyleMaterials => STYLE_MATERIALS[arch];

/** Deterministic 32-bit FNV-1a hash normalized to [0, 1). */
export const hashSeed01 = (seed: number, salt: string): number => {
  let h = (2166136261 ^ (seed | 0)) >>> 0;
  for (let i = 0; i < salt.length; i += 1) {
    h ^= salt.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h / 4294967296;
};

export const signedSeed = (seed: number, salt: string): number => hashSeed01(seed, salt) * 2 - 1;

export interface LocalBoxDraft {
  readonly tag: string;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly tile: string;
  readonly layer?: InteriorRenderLayer;
  readonly colorTint?: string;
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

const rotatePt = ([x, y, z]: Vec3, w16: number, d16: number, facing: CardinalFacing): Vec3 => {
  if (facing === 'east') return [d16 - z, y, x];
  if (facing === 'south') return [w16 - x, y, d16 - z];
  if (facing === 'west') return [z, y, w16 - x];
  return [x, y, z];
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
  const rotW = facing === 'east' || facing === 'west' ? d16 : w16;
  const rotD = facing === 'east' || facing === 'west' ? w16 : d16;
  const pivot: Vec3 = [origin16[0] + rotW / 2, origin16[1], origin16[2] + rotD / 2];
  return drafts.map((b, idx) => {
    const a = rotatePt(b.from, w16, d16, facing);
    const c = rotatePt(b.to, w16, d16, facing);
    const from16: Vec3 = [
      origin16[0] + Math.min(a[0], c[0]),
      origin16[1] + Math.min(a[1], c[1]),
      origin16[2] + Math.min(a[2], c[2]),
    ];
    const to16: Vec3 = [
      origin16[0] + Math.max(a[0], c[0]),
      origin16[1] + Math.max(a[1], c[1]),
      origin16[2] + Math.max(a[2], c[2]),
    ];
    return {
      id: `${id}:${b.tag}:${idx}`,
      from_16: from16,
      to_16: to16,
      tile_id: b.tile,
      layer: b.layer ?? 'opaque',
      ...(b.colorTint ? { color_tint: b.colorTint } : {}),
      ...(Math.abs(rotationYDeg) > 0.01 ? { rotation_y_deg: rotationYDeg, pivot_16: pivot } : {}),
      ...(from16[1] === origin16[1] ? { contact_ao: 0.7 } : {}),
      semantic_tag: `prop:${b.tag}`,
      ...(zoneId ? { zone_id: zoneId } : {}),
    };
  });
};

type BoxRow = Parameters<typeof box16>;
const toBoxes = (rows: readonly BoxRow[]): LocalBoxDraft[] => rows.map((r) => box16(...r));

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
  const rows: BoxRow[] = [];
  for (const [place, lx, lz] of corners) {
    if (!place) continue;
    rows.push(
      ['foot', lx - 0.1, 0, lz - 0.1, lx + legW + 0.1, 1.1, lz + legW + 0.1, metal],
      ['leg', lx, 1.1, lz, lx + legW, legTop, lz + legW, legTile],
    );
  }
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
  const [ax0, ax1] = [joins.left ? 0 : 1.5, joins.right ? w16 : w16 - 1.5];
  const [az0, az1] = [joins.front ? 0 : 1.5, joins.back ? d16 : d16 - 1.5];
  const rows: BoxRow[] = [
    ['top', 0, h - topThick + 0.6, 0, w16, h, d16, mat.wood],
    ['sub_top', lx0, h - topThick - 0.3, lz0, lx1, h - topThick + 0.6, lz1, mat.darkWood],
    ['apron', ax0, h - topThick - 1.7, az0, ax1, h - topThick - 0.3, az1, mat.darkWood],
    ...tableCornerRows(w16, d16, joins, inset, legW, h - topThick - 1.7, legTile, mat.metal),
  ];
  if (!isLow && !joins.left && !joins.right) {
    rows.push(...tableStretcherRows(w16, d16, inset, legW, mat.darkWood));
  }
  if (!isLow && style === 'scifi') {
    const g = mat.emissiveColor;
    rows.push([
      'trim_glow',
      1,
      h - topThick,
      0,
      w16 - 1,
      h - topThick + 0.5,
      0.5,
      mat.accent,
      'emissive',
      g,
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
    const ledColor = style === 'scifi' ? mat.emissiveColor : '#ffd68a';
    rows.push(['under_led', 1, 11.4, 0.3, w16 - 1, 12.1, 0.9, mat.accent, 'emissive', ledColor]);
  }
  return toBoxes(rows);
};

const sofaSideRows = (side: 'l' | 'r', w16: number, mat: StyleMaterials): BoxRow[] => {
  const [fx0, fx1] = side === 'l' ? [0.6, 2.2] : [w16 - 2.2, w16 - 0.6];
  const [ax0, ax1] = side === 'l' ? [0.2, 2.5] : [w16 - 2.5, w16 - 0.2];
  const [cx0, cx1] = side === 'l' ? [0, 2.7] : [w16 - 2.7, w16];
  return [
    [`foot_f${side}`, fx0, 0, 2.4, fx1, 2, 4.0, mat.metal],
    [`foot_b${side}`, fx0, 0, 13.4, fx1, 2, 15.0, mat.metal],
    [`arm_${side}`, ax0, 2, 2.2, ax1, 10.6, 15.6, mat.darkWood],
    [`arm_cap_${side}`, cx0, 10.6, 1.8, cx1, 11.8, 16.0, mat.wood],
  ];
};

export const buildSofaBoxes = (
  w16: number,
  mat: StyleMaterials,
  joins: JoinEdges,
): readonly LocalBoxDraft[] => {
  const [x0, x1] = [joins.left ? 0 : 2.5, joins.right ? w16 : w16 - 2.5];
  const rows: BoxRow[] = [
    ['base', x0, 2, 2, x1, 5.5, 15.5, mat.darkWood],
    ['cushion', x0, 5.5, 2.2, x1, 8.5, 12.5, mat.fabric],
    ['back_pad', x0, 8.5, 12.0, x1, 14.3, 14.5, mat.fabric],
    ['back', x0, 5.5, 14.5, x1, 15.5, 16.0, mat.darkWood],
  ];
  if (!joins.left) rows.push(...sofaSideRows('l', w16, mat));
  if (!joins.right) rows.push(...sofaSideRows('r', w16, mat));
  return toBoxes(rows);
};

const swivelChairRows = (mat: StyleMaterials): BoxRow[] => [
  ['caster_w', 2.8, 0, 7.2, 4.2, 1.0, 8.8, mat.darkWood],
  ['caster_e', 11.8, 0, 7.2, 13.2, 1.0, 8.8, mat.darkWood],
  ['caster_n', 7.2, 0, 2.8, 8.8, 1.0, 4.2, mat.darkWood],
  ['caster_s', 7.2, 0, 11.8, 8.8, 1.0, 13.2, mat.darkWood],
  ['base_x', 3, 0.9, 7.2, 13, 2.0, 8.8, mat.metal],
  ['base_z', 7.2, 0.9, 3, 8.8, 2.0, 13, mat.metal],
  ['stem', 7.2, 2.0, 7.2, 8.8, 6.8, 8.8, mat.metal],
  ['seat_pan', 3.3, 6.8, 3.3, 12.7, 7.5, 12.7, mat.metal],
  ['seat', 3, 7.5, 3, 13, 9, 13, mat.fabric],
  ['spine', 7.2, 9, 12.2, 8.8, 14.5, 13.4, mat.metal],
  ['back', 3.5, 11.0, 11.5, 12.5, 18.5, 12.8, mat.fabric],
  ['arm_l_post', 2.7, 8.0, 7.2, 3.5, 11.0, 8.6, mat.metal],
  ['arm_l_pad', 2.4, 11.0, 4.6, 3.6, 11.8, 11.6, mat.darkWood],
  ['arm_r_post', 12.5, 8.0, 7.2, 13.3, 11.0, 8.6, mat.metal],
  ['arm_r_pad', 12.4, 11.0, 4.6, 13.6, 11.8, 11.6, mat.darkWood],
];

const diningChairRows = (mat: StyleMaterials): BoxRow[] => [
  ['leg_fl', 3, 0, 3, 4.5, 7, 4.5, mat.trim],
  ['leg_fr', 11.5, 0, 3, 13, 7, 4.5, mat.trim],
  ['leg_bl', 3, 0, 11.5, 4.5, 18.2, 13, mat.trim],
  ['leg_br', 11.5, 0, 11.5, 13, 18.2, 13, mat.trim],
  ['stretcher_l', 3.4, 2.5, 4.5, 4.1, 3.4, 11.5, mat.darkWood],
  ['stretcher_r', 11.9, 2.5, 4.5, 12.6, 3.4, 11.5, mat.darkWood],
  ['stretcher_f', 4.5, 2.5, 3.4, 11.5, 3.4, 4.1, mat.darkWood],
  ['seat', 2.5, 7, 2.5, 13.5, 8.5, 13.5, mat.wood],
  ['slat_lo', 4.5, 11, 11.8, 11.5, 12.8, 12.8, mat.wood],
  ['slat_hi', 4.5, 14, 11.8, 11.5, 15.8, 12.8, mat.wood],
  ['crest', 2.8, 16.6, 11.4, 13.2, 18.6, 13.2, mat.wood],
];

export const buildChairBoxes = (mat: StyleMaterials, isSwivel: boolean): readonly LocalBoxDraft[] =>
  toBoxes(isSwivel ? swivelChairRows(mat) : diningChairRows(mat));

export const buildCushionBoxes = (mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['pad', 2, 0, 2, 14, 2, 14, mat.fabric],
    ['tuft', 3, 2, 3, 13, 2.8, 13, mat.accent],
  ]);

export const buildShelvingBoxes = (
  w16: number,
  mat: StyleMaterials,
  isWallShelf: boolean,
  seed: number,
): readonly LocalBoxDraft[] => {
  if (isWallShelf) {
    return toBoxes([
      ['plank', 0, 0, 9, w16, 1.5, 16, mat.wood],
      ['lip', 0, 0.2, 8.4, w16, 1.5, 9.0, mat.trim],
      ['bracket_l', 2, -3, 11, 3.5, 0, 16, mat.metal],
      ['bracket_r', w16 - 3.5, -3, 11, w16 - 2, 0, 16, mat.metal],
    ]);
  }
  const rows: BoxRow[] = [
    ['plinth', 0.6, 0, 9.4, w16 - 0.6, 2, 15.8, mat.darkWood],
    ['side_l', 0, 0, 9, 1.5, 27.5, 16, mat.trim],
    ['side_r', w16 - 1.5, 0, 9, w16, 27.5, 16, mat.trim],
    ['back', 1.5, 2, 15, w16 - 1.5, 27.5, 16, mat.darkWood],
    ['crown', 0, 26.8, 8.4, w16, 28.4, 16, mat.trim],
  ];
  for (const sy of [2, 10, 18, 25.5]) {
    rows.push(['shelf', 1.5, sy, 9.5, w16 - 1.5, sy + 1.3, 15, mat.wood]);
    if (sy < 20) {
      const bw = 2 + Math.floor(hashSeed01(seed, `bk_${sy}`) * 3);
      rows.push(
        ['books', 2.4, sy + 1.3, 10.5, 2.4 + bw, sy + 6.2, 14.5, mat.fabric],
        ['bookend', 2.4 + bw, sy + 1.3, 11.2, 3.2 + bw, sy + 4.4, 13.8, mat.metal],
      );
    }
  }
  return toBoxes(rows);
};

export const buildTerminalBoxes = (
  w16: number,
  mat: StyleMaterials,
  joins: JoinEdges,
): readonly LocalBoxDraft[] => {
  const [x0, x1] = [joins.left ? 0 : 1, joins.right ? w16 : w16 - 1];
  return toBoxes([
    ['pedestal_l', x0 + 0.6, 0, 3.5, x0 + 2.6, 10, 14.5, mat.metal],
    ['pedestal_r', x1 - 2.6, 0, 3.5, x1 - 0.6, 10, 14.5, mat.metal],
    ['pedestal', x0 + 2.6, 1.5, 8.5, x1 - 2.6, 10, 15, mat.darkWood],
    ['desk', 0, 10, 1, w16, 12, 15.5, mat.metal],
    ['desk_lip', 0.5, 11.3, 0.6, w16 - 0.5, 12, 1.2, mat.accent],
    ['keybank', 2, 12, 2.5, w16 - 2, 13.3, 8, mat.darkWood],
    ['key_glow', 2.5, 13.3, 3.0, w16 - 2.5, 13.6, 3.6, mat.accent, 'emissive', mat.emissiveColor],
    ['stand_neck', w16 / 2 - 2, 12, 12.2, w16 / 2 + 2, 14.2, 14.4, mat.metal],
    ['bezel', 1, 13.2, 11, w16 - 1, 24.4, 14, mat.metal],
    ['screen', 2, 14.4, 10.4, w16 - 2, 23.2, 11.2, mat.accent, 'emissive', mat.emissiveColor],
  ]);
};

export const buildFireplaceBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['hearth', 0, 0, 0, w16, 2.2, 16, mat.stone],
    ['hearth_lip', 1.4, 2.2, 1.2, w16 - 1.4, 3.2, 14.8, mat.stone],
    ['jamb_l', 0, 3, 4, 4, 22, 16, mat.stone],
    ['jamb_r', w16 - 4, 3, 4, w16, 22, 16, mat.stone],
    ['fireback', 4, 3, 12, w16 - 4, 22, 16, mat.darkWood],
    ['andiron_l', 4.6, 3.2, 5.2, 5.6, 5.2, 10.8, mat.metal],
    ['andiron_r', w16 - 5.6, 3.2, 5.2, w16 - 4.6, 5.2, 10.8, mat.metal],
    ['embers', 5.2, 3.2, 6, w16 - 5.2, 5.4, 12, 'hearth_ember', 'emissive', '#ff5a14'],
    ['flame', 6.4, 5.4, 7.5, w16 - 6.4, 11.4, 11, 'hearth_ember', 'emissive', '#ff9c2a'],
    ['flame_core', 7.4, 6.2, 8.2, w16 - 7.4, 9.6, 10.2, 'hearth_ember', 'emissive', '#ffe680'],
    ['mantle', 0, 22, 1.6, w16, 25, 16, mat.wood],
    ['mantle_trim', 0.5, 21.4, 2.2, w16 - 0.5, 22, 3.2, mat.metal],
    ['hood', 2, 25, 6, w16 - 2, 32, 16, mat.stone],
  ]);

const cornerRows = (
  tag: string,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  w: number,
  y0: number,
  y1: number,
  tile: string,
): BoxRow[] => [
  [`${tag}_fl`, x0, y0, z0, x0 + w, y1, z0 + w, tile],
  [`${tag}_fr`, x1 - w, y0, z0, x1, y1, z0 + w, tile],
  [`${tag}_bl`, x0, y0, z1 - w, x0 + w, y1, z1, tile],
  [`${tag}_br`, x1 - w, y0, z1 - w, x1, y1, z1, tile],
];

const barrelRackBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['skid_l', 0.8, 0, 1.8, 3.2, 1.5, 14.2, mat.darkWood],
    ['skid_r', w16 - 3.2, 0, 1.8, w16 - 0.8, 1.5, 14.2, mat.darkWood],
    ['cradle_l', 1, 1.5, 2, 3, 14, 14, mat.trim],
    ['cradle_r', w16 - 3, 1.5, 2, w16 - 1, 14, 14, mat.trim],
    ['barrel_lo', 3, 2, 3, w16 - 3, 11, 13, 'barrel_side'],
    ['hoop_l', 4, 1.8, 2.8, 5.5, 11.2, 13.2, mat.metal],
    ['hoop_r', w16 - 5.5, 1.8, 2.8, w16 - 4, 11.2, 13.2, mat.metal],
    ['spigot', w16 / 2 - 1, 5, 1, w16 / 2 + 1, 7, 3, mat.metal],
    ['spigot_tap', w16 / 2 - 0.4, 7, 1.1, w16 / 2 + 0.4, 8.2, 1.9, mat.accent],
  ]);

const displayCaseBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] => {
  const [hw, em] = [w16 / 2, mat.emissiveColor];
  return toBoxes([
    ['plinth', 1, 0, 1, w16 - 1, 9.5, 15, mat.darkWood],
    ['plinth_trim', 0.8, 9.5, 0.8, w16 - 0.8, 10.3, 15.2, mat.metal],
    ['liner', 2, 10.3, 2, w16 - 2, 11.5, 14, mat.fabric],
    ['relic_base', hw - 2.6, 11.5, 5.4, hw + 2.6, 12.3, 10.6, mat.metal],
    ['relic', hw - 1.8, 12.3, 6.2, hw + 1.8, 16.4, 9.8, mat.accent, 'emissive', em],
    ...cornerRows('mullion', 1.3, w16 - 1.3, 1.3, 14.7, 0.8, 10.3, 24, mat.metal),
    ['glass', 1.6, 10.3, 1.6, w16 - 1.6, 24, 14.4, 'glass', 'translucent'],
    ['cap', 1, 24, 1, w16 - 1, 25.5, 15, mat.trim],
  ]);
};

const holoScreenBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['emitter_base', 1.5, 0, 5.5, w16 - 1.5, 1.4, 10.5, mat.darkWood],
    ['emitter', 2.2, 1.4, 6, w16 - 2.2, 3, 10, mat.metal],
    ['fin_l', 1.5, 1.4, 6.5, 2.3, 4.5, 9.5, mat.metal],
    ['fin_r', w16 - 2.3, 1.4, 6.5, w16 - 1.5, 4.5, 9.5, mat.metal],
    ['beam', 2, 3, 7.5, w16 - 2, 22, 8.5, mat.accent, 'translucent', mat.emissiveColor],
    ['scan_hi', 3, 16, 7.2, w16 - 3, 18.6, 8.8, mat.accent, 'emissive', mat.emissiveColor],
    ['scan_mid', 4.5, 12.2, 7.2, w16 - 4.5, 14.0, 8.8, mat.accent, 'emissive', mat.emissiveColor],
    ['scan_lo', 3.8, 7.8, 7.2, w16 - 3.8, 10.0, 8.8, mat.accent, 'emissive', mat.emissiveColor],
    ['top_bar', 2, 21.5, 7.1, w16 - 2, 22.6, 8.9, mat.accent, 'emissive', mat.emissiveColor],
  ]);

const cabinetBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ...cornerRows('foot', 1.0, w16 - 1.0, 2.2, 15.0, 1.6, 0, 2, mat.metal),
    ['carcass', 0.6, 2, 2, w16 - 0.6, 22, 15.5, mat.darkWood],
    ['door_l', 1.5, 3, 1.2, w16 / 2 - 0.3, 21, 2, mat.wood],
    ['door_r', w16 / 2 + 0.3, 3, 1.2, w16 - 1.5, 21, 2, mat.wood],
    ['handle_l', w16 / 2 - 2.0, 10.5, 0.6, w16 / 2 - 1.1, 13.8, 1.2, mat.metal],
    ['handle_r', w16 / 2 + 1.1, 10.5, 0.6, w16 / 2 + 2.0, 13.8, 1.2, mat.metal],
    ['crown', 0, 22, 1, w16, 24, 16, mat.trim],
  ]);

export const buildStorageBoxes = (
  kind: 'barrel_rack' | 'display_case' | 'cabinet' | 'holo_screen',
  w16: number,
  mat: StyleMaterials,
): readonly LocalBoxDraft[] => {
  if (kind === 'barrel_rack') return barrelRackBoxes(w16, mat);
  if (kind === 'display_case') return displayCaseBoxes(w16, mat);
  if (kind === 'holo_screen') return holoScreenBoxes(w16, mat);
  return cabinetBoxes(w16, mat);
};
