import {
  hashSeed01,
  toBoxes,
  type BoxRow,
  type JoinEdges,
  type LocalBoxDraft,
  type StyleMaterials,
} from './propsGeo';

const emRow = (
  n: string,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  c: string,
  r: 'emissive' | 'translucent' = 'emissive',
  t = 'stained_glass',
): BoxRow => [n, x0, y0, z0, x1, y1, z1, t, r, c];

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
  ['lumbar', 4.2, 10.6, 11.2, 11.8, 12.4, 12.0, mat.accent],
  ['back', 3.5, 11.0, 11.7, 12.5, 18.5, 12.9, mat.fabric],
  ['headrest', 5.2, 18.5, 11.4, 10.8, 20.6, 12.7, mat.fabric],
  ['arm_l_post', 2.7, 8.0, 7.2, 3.5, 11.0, 8.6, mat.metal],
  ['arm_l_pad', 2.4, 11.0, 4.6, 3.6, 11.8, 11.6, mat.darkWood],
  ['arm_r_post', 12.5, 8.0, 7.2, 13.3, 11.0, 8.6, mat.metal],
  ['arm_r_pad', 12.4, 11.0, 4.6, 13.6, 11.8, 11.6, mat.darkWood],
];

const diningChairRows = (mat: StyleMaterials): BoxRow[] => [
  ['foot_fl', 3.1, 0, 3.1, 4.4, 1.0, 4.4, mat.metal],
  ['foot_fr', 11.6, 0, 3.1, 12.9, 1.0, 4.4, mat.metal],
  ['foot_bl', 3.1, 0, 11.6, 4.4, 1.0, 12.9, mat.metal],
  ['foot_br', 11.6, 0, 11.6, 12.9, 1.0, 12.9, mat.metal],
  ['leg_fl', 3, 1.0, 3, 4.5, 7, 4.5, mat.trim],
  ['leg_fr', 11.5, 1.0, 3, 13, 7, 4.5, mat.trim],
  ['leg_bl', 3, 1.0, 11.5, 4.5, 18.2, 13, mat.trim],
  ['leg_br', 11.5, 1.0, 11.5, 13, 18.2, 13, mat.trim],
  ['stretcher_l', 3.4, 2.5, 4.5, 4.1, 3.4, 11.5, mat.darkWood],
  ['stretcher_r', 11.9, 2.5, 4.5, 12.6, 3.4, 11.5, mat.darkWood],
  ['stretcher_f', 4.5, 2.5, 3.4, 11.5, 3.4, 4.1, mat.darkWood],
  ['stretcher_b', 4.5, 2.5, 11.9, 11.5, 3.4, 12.6, mat.darkWood],
  ['apron_f', 4.2, 6.2, 3.1, 11.8, 7.0, 3.8, mat.darkWood],
  ['seat', 2.5, 7, 2.5, 13.5, 8.3, 13.5, mat.wood],
  ['seat_pad', 3.1, 8.3, 3.1, 12.9, 8.9, 12.9, mat.fabric],
  ['slat_lo', 4.5, 10.6, 11.8, 11.5, 12.0, 12.8, mat.wood],
  ['slat_hi', 4.5, 14.4, 11.8, 11.5, 15.8, 12.8, mat.wood],
  ['splat_l', 5.4, 12.0, 11.9, 6.5, 14.4, 12.7, mat.darkWood],
  ['splat_c', 7.45, 12.0, 11.9, 8.55, 14.4, 12.7, mat.darkWood],
  ['splat_r', 9.5, 12.0, 11.9, 10.6, 14.4, 12.7, mat.darkWood],
  ['crest', 2.8, 16.6, 11.4, 13.2, 18.6, 13.2, mat.wood],
];

export const buildChairBoxes = (mat: StyleMaterials, isSwivel: boolean): readonly LocalBoxDraft[] =>
  toBoxes(isSwivel ? swivelChairRows(mat) : diningChairRows(mat));

export const buildStoolBoxes = (mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['leg_fl', 4.4, 0, 4.4, 5.6, 9.8, 5.6, mat.darkWood],
    ['leg_fr', 10.4, 0, 4.4, 11.6, 9.8, 5.6, mat.darkWood],
    ['leg_bl', 4.4, 0, 10.4, 5.6, 9.8, 11.6, mat.darkWood],
    ['leg_br', 10.4, 0, 10.4, 11.6, 9.8, 11.6, mat.darkWood],
    ['ring_n', 5.2, 3.2, 4.6, 10.8, 4.0, 5.4, mat.metal],
    ['ring_s', 5.2, 3.2, 10.6, 10.8, 4.0, 11.4, mat.metal],
    ['ring_w', 4.6, 3.2, 5.4, 5.4, 4.0, 10.6, mat.metal],
    ['ring_e', 10.6, 3.2, 5.4, 11.4, 4.0, 10.6, mat.metal],
    ['seat_rim', 3.4, 9.6, 3.4, 12.6, 10.6, 12.6, mat.wood],
    ['seat_pad', 4.0, 10.6, 4.0, 12.0, 11.4, 12.0, mat.fabric],
  ]);

export const buildRugBoxes = (
  w16: number,
  d16: number,
  mat: StyleMaterials,
): readonly LocalBoxDraft[] => {
  const [mw, md] = [Math.min(4, w16 * 0.2), Math.min(4, d16 * 0.2)];
  const rows: BoxRow[] = [
    ['border', 0.8, 0, 1.0, w16 - 0.8, 0.42, d16 - 1.0, mat.darkWood],
    ['inlay_n', 1.6, 0.22, 1.7, w16 - 1.6, 0.48, 2.2, mat.accent],
    ['inlay_s', 1.6, 0.22, d16 - 2.2, w16 - 1.6, 0.48, d16 - 1.7, mat.accent],
    ['inlay_w', 1.6, 0.22, 1.7, 2.1, 0.48, d16 - 1.7, mat.accent],
    ['inlay_e', w16 - 2.1, 0.22, 1.7, w16 - 1.6, 0.48, d16 - 1.7, mat.accent],
    ['field', 2.2, 0.15, 2.2, w16 - 2.2, 0.54, d16 - 2.2, mat.fabric],
    ['medallion', w16 / 2 - mw, 0.35, d16 / 2 - md, w16 / 2 + mw, 0.64, d16 / 2 + md, mat.accent],
    [
      'medallion_core',
      w16 / 2 - mw * 0.5,
      0.45,
      d16 / 2 - md * 0.5,
      w16 / 2 + mw * 0.5,
      0.72,
      d16 / 2 + md * 0.5,
      mat.trim,
    ],
  ];
  for (let x = 1.4; x <= w16 - 2.0; x += 1.35) {
    rows.push(
      [`fringe_n_${Math.round(x * 10)}`, x, 0, 0.15, x + 0.85, 0.28, 1.0, mat.trim],
      [`fringe_s_${Math.round(x * 10)}`, x, 0, d16 - 1.0, x + 0.85, 0.28, d16 - 0.15, mat.trim],
    );
  }
  return toBoxes(rows);
};

export const buildBedBoxes = (
  w16: number,
  d16: number,
  mat: StyleMaterials,
): readonly LocalBoxDraft[] => {
  const [mx, dw] = [w16 * 0.5, mat.darkWood];
  return toBoxes([
    ...cornerRows('leg', 1.2, w16 - 1.2, 1.2, d16 - 1.2, 1.8, 0, 3.0, dw),
    ['frame', 1.0, 3.0, 1.0, w16 - 1.0, 6.2, d16 - 1.0, mat.wood],
    ['head_post_l', 0.3, 2.5, d16 - 3.3, 1.9, 20.5, d16 - 0.2, dw],
    ['head_post_r', w16 - 1.9, 2.5, d16 - 3.3, w16 - 0.3, 20.5, d16 - 0.2, dw],
    ['headboard', 1.5, 4.0, d16 - 2.8, w16 - 1.5, 17.5, d16 - 0.5, dw],
    ['head_inlay', 2.4, 8.2, d16 - 3.2, w16 - 2.4, 15.8, d16 - 2.5, mat.wood],
    ['head_cap', 0.1, 17.5, d16 - 3.5, w16 - 0.1, 19.0, d16, mat.trim],
    ['foot_post_l', 0.5, 3.0, 0.4, 1.9, 10.4, 2.2, dw],
    ['foot_post_r', w16 - 1.9, 3.0, 0.4, w16 - 0.5, 10.4, 2.2, dw],
    ['footboard', 1.5, 3.2, 0.7, w16 - 1.5, 8.6, 2.1, dw],
    ['mattress', 1.6, 6.2, 2.2, w16 - 1.6, 8.8, d16 - 3.0, 'plaster_cream'],
    ['duvet', 1.4, 6.4, 2.0, w16 - 1.4, 9.4, d16 - 9.8, mat.fabric],
    ['duvet_fold', 1.4, 8.8, d16 - 10.2, w16 - 1.4, 9.8, d16 - 8.2, 'plaster_white'],
    ['bed_runner', 1.3, 6.6, 2.4, w16 - 1.3, 9.55, 6.2, mat.accent],
    ['pillow_l', 2.2, 8.8, d16 - 7.8, mx - 0.4, 10.9, d16 - 3.4, 'plaster_white'],
    ['pillow_r', mx + 0.4, 8.8, d16 - 7.8, w16 - 2.2, 10.9, d16 - 3.4, 'plaster_white'],
    ['bolster', 3.4, 9.2, d16 - 8.5, w16 - 3.4, 11.3, d16 - 6.8, mat.accent],
  ]);
};

export const buildNightstandBoxes = (mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ...cornerRows('foot', 1.4, 14.6, 2.0, 15.0, 1.4, 0, 2.0, mat.metal),
    ['carcass', 1.0, 2.0, 2.0, 15.0, 11.2, 15.5, mat.darkWood],
    ['drawer', 1.8, 5.6, 1.3, 14.2, 10.2, 2.0, mat.wood],
    ['knob', 6.8, 7.4, 0.7, 9.2, 8.4, 1.3, mat.metal],
    ['top', 0.4, 11.2, 1.2, 15.6, 12.4, 16.0, mat.trim],
    ['lamp_base', 6.0, 12.4, 6.5, 10.0, 13.2, 10.5, mat.metal],
    ['lamp_stem', 7.4, 13.2, 7.9, 8.6, 15.0, 9.1, mat.metal],
    ['lamp_glow', 6.4, 15.0, 6.9, 9.6, 17.0, 10.1, 'stained_glass', 'emissive', mat.emissiveColor],
  ]);

export const buildCushionBoxes = (mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ['pad', 2, 0, 2, 14, 2, 14, mat.fabric],
    ['tuft', 3, 2, 3, 13, 2.8, 13, mat.accent],
  ]);

const shelfRightItem = (
  sy: number,
  rx: number,
  w16: number,
  yBase: number,
  mat: StyleMaterials,
): BoxRow[] => {
  if (sy === 2) {
    return [
      ['crate', rx, yBase, 10.2, w16 - 2.0, yBase + 3.6, 14.4, mat.darkWood],
      ['crate_trim', rx + 0.3, yBase + 1.2, 10.0, w16 - 2.3, yBase + 1.9, 10.3, mat.metal],
    ];
  }
  if (sy === 10) {
    return [
      ['vase_body', rx + 0.8, yBase, 10.8, rx + 3.0, yBase + 3.4, 13.0, 'terracotta'],
      ['vase_neck', rx + 1.3, yBase + 3.4, 11.3, rx + 2.5, yBase + 4.4, 12.5, 'plaster_cream'],
    ];
  }
  return [
    ['folio_1', rx, yBase, 10.6, w16 - 2.2, yBase + 1.2, 14.0, 'plaster_cream'],
    ['folio_2', rx + 0.4, yBase + 1.2, 10.9, w16 - 2.6, yBase + 2.3, 13.7, mat.fabric],
  ];
};

const shelfLevelItems = (sy: number, w16: number, mat: StyleMaterials, seed: number): BoxRow[] => {
  const yBase = sy + 1.3;
  const bw = 2 + Math.floor(hashSeed01(seed, `bk_${sy}`) * 3);
  const rows: BoxRow[] = [
    ['books', 2.4, yBase, 10.5, 2.4 + bw, yBase + 4.9, 14.5, mat.fabric],
    ['books_hi', 2.6 + bw, yBase, 10.7, 4.0 + bw, yBase + 5.5, 14.3, mat.accent],
    ['bookend', 4.0 + bw, yBase, 11.0, 4.9 + bw, yBase + 3.4, 14.0, mat.metal],
  ];
  const rx = w16 - 5.2;
  if (rx > 5.5 + bw) rows.push(...shelfRightItem(sy, rx, w16, yBase, mat));
  return rows;
};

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
    ['side_l', 0, 0, 9, 1.5, 26.7, 16, mat.trim],
    ['side_r', w16 - 1.5, 0, 9, w16, 26.7, 16, mat.trim],
    ['back', 1.5, 2, 15, w16 - 1.5, 26.7, 16, mat.darkWood],
    ['crown', 0, 26.5, 8.4, w16, 28.0, 16, mat.trim],
  ];
  for (const sy of [2, 10, 18, 25.2]) {
    rows.push(['shelf', 1.5, sy, 9.5, w16 - 1.5, sy + 1.3, 15, mat.wood]);
    if (sy < 20) rows.push(...shelfLevelItems(sy, w16, mat, seed));
  }
  return toBoxes(rows);
};

const terminalDeskRows = (w16: number, x0: number, x1: number, mat: StyleMaterials): BoxRow[] => {
  const [kx0, kx1] = [Math.max(3.0, w16 * 0.5 - 6.0), Math.min(w16 - 3.0, w16 * 0.5 + 6.0)];
  const em = mat.emissiveColor;
  return [
    ['pedestal_l', x0 + 0.6, 0, 3.5, x0 + 2.6, 10, 14.5, mat.metal],
    ['pedestal_r', x1 - 2.6, 0, 3.5, x1 - 0.6, 10, 14.5, mat.metal],
    ['pedestal', x0 + 2.6, 1.5, 8.5, x1 - 2.6, 10, 15, mat.darkWood],
    ['pedestal_louver', x0 + 3.4, 5.5, 8.1, x1 - 3.4, 6.2, 8.6, 'stained_glass', 'emissive', em],
    ['desk', 0, 10, 1, w16, 12, 15.5, mat.metal],
    ['desk_lip', 0.5, 11.3, 0.6, w16 - 0.5, 12, 1.2, mat.accent],
    ['keybank', kx0, 12, 2.5, kx1, 13.0, 8.0, mat.darkWood],
    ['key_keys', kx0 + 0.4, 13.0, 3.6, kx1 - 0.4, 13.4, 7.6, mat.trim],
    ['key_glow', kx0 + 0.5, 13.0, 2.8, kx1 - 0.5, 13.45, 3.4, 'stained_glass', 'emissive', em],
  ];
};

const terminalHoodRows = (w16: number, mat: StyleMaterials): BoxRow[] => {
  const em = mat.emissiveColor;
  return [
    ['stand_neck', w16 / 2 - 2, 12, 12.2, w16 / 2 + 2, 14.2, 14.4, mat.metal],
    ['bezel', 1.4, 13.4, 11.2, w16 - 1.4, 24.4, 14.2, mat.metal],
    ['hood_top', 1.0, 24.4, 9.6, w16 - 1.0, 25.4, 14.6, mat.darkWood],
    ['hood_cheek_l', 1.0, 13.8, 9.8, 1.6, 24.4, 14.4, mat.darkWood],
    ['hood_cheek_r', w16 - 1.6, 13.8, 9.8, w16 - 1.0, 24.4, 14.4, mat.darkWood],
    ['screen', 2.2, 14.4, 10.6, w16 - 2.2, 23.2, 11.4, 'stained_glass', 'emissive', em],
    ['status_strip_l', 1.2, 15.0, 9.5, 1.5, 22.8, 10.0, 'stained_glass', 'emissive', em],
    [
      'status_strip_r',
      w16 - 1.5,
      15.0,
      9.5,
      w16 - 1.2,
      22.8,
      10.0,
      'stained_glass',
      'emissive',
      em,
    ],
  ];
};

export const buildTerminalBoxes = (
  w16: number,
  mat: StyleMaterials,
  joins: JoinEdges,
): readonly LocalBoxDraft[] => {
  const [x0, x1] = [joins.left ? 0 : 1, joins.right ? w16 : w16 - 1];
  return toBoxes([...terminalDeskRows(w16, x0, x1, mat), ...terminalHoodRows(w16, mat)]);
};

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
    emRow(
      'embers',
      5.2,
      3.2,
      6.0,
      w16 - 5.2,
      5.0,
      11.6,
      mat.emberColor,
      'emissive',
      'hearth_ember',
    ),
    emRow(
      'flame',
      6.4,
      6.4,
      7.2,
      w16 - 6.4,
      11.6,
      10.4,
      mat.emberColor,
      'emissive',
      'hearth_ember',
    ),
    emRow(
      'flame_core',
      7.4,
      7.0,
      7.8,
      w16 - 7.4,
      10.0,
      9.8,
      mat.emberCoreColor,
      'emissive',
      'hearth_ember',
    ),
    ['corbel_l', 0.4, 19.5, 2.2, 3.8, 22.0, 4.2, mat.trim],
    ['corbel_r', w16 - 3.8, 19.5, 2.2, w16 - 0.4, 22.0, 4.2, mat.trim],
    ['mantle', 0, 22, 1.6, w16, 25, 16, mat.wood],
    ['mantle_trim', 0.5, 21.4, 2.2, w16 - 0.5, 22, 3.2, mt],
    ['hood', 2, 25, 6, w16 - 2, 32, 16, st],
  ]);
};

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
    ['relic', hw - 1.8, 12.3, 6.2, hw + 1.8, 16.4, 9.8, 'stained_glass', 'emissive', em],
    ...cornerRows('mullion', 1.3, w16 - 1.3, 1.3, 14.7, 0.8, 10.3, 24, mat.metal),
    ['glass', 1.6, 10.3, 1.6, w16 - 1.6, 24, 14.4, 'glass', 'translucent'],
    ['cap', 1, 24, 1, w16 - 1, 25.5, 15, mat.trim],
  ]);
};

const holoScreenBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] => {
  const em = mat.emissiveColor;
  return toBoxes([
    ['emitter_base', 1.5, 0, 5.5, w16 - 1.5, 1.4, 10.5, mat.darkWood],
    ['emitter', 2.2, 1.4, 6, w16 - 2.2, 3, 10, mat.metal],
    ['fin_l', 1.5, 1.4, 6.5, 2.3, 4.5, 9.5, mat.metal],
    ['fin_r', w16 - 2.3, 1.4, 6.5, w16 - 1.5, 4.5, 9.5, mat.metal],
    emRow('beam', 2, 3, 7.5, w16 - 2, 22, 8.5, em, 'translucent'),
    emRow('scan_hi', 3, 16, 7.2, w16 - 3, 18.6, 8.8, em),
    emRow('scan_mid', 4.5, 12.2, 7.2, w16 - 4.5, 14.0, 8.8, em),
    emRow('scan_lo', 3.8, 7.8, 7.2, w16 - 3.8, 10.0, 8.8, em),
    emRow('top_bar', 2, 21.5, 7.1, w16 - 2, 22.6, 8.9, em),
  ]);
};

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

const wardrobeBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ...cornerRows('foot', 1.0, w16 - 1.0, 2.0, 15.0, 1.6, 0, 2.0, mat.darkWood),
    ['carcass', 0.6, 2.0, 2.0, w16 - 0.6, 28.5, 15.6, mat.darkWood],
    ['door_l', 1.4, 3.0, 1.2, w16 / 2 - 0.3, 27.5, 2.0, mat.wood],
    ['door_r', w16 / 2 + 0.3, 3.0, 1.2, w16 - 1.4, 27.5, 2.0, mat.wood],
    ['handle_l', w16 / 2 - 1.8, 13.5, 0.6, w16 / 2 - 1.0, 16.5, 1.2, mat.metal],
    ['handle_r', w16 / 2 + 1.0, 13.5, 0.6, w16 / 2 + 1.8, 16.5, 1.2, mat.metal],
    ['crown', 0, 28.5, 0.8, w16, 30.5, 16.0, mat.trim],
  ]);

export const buildStorageBoxes = (
  kind: 'barrel_rack' | 'display_case' | 'cabinet' | 'wardrobe' | 'holo_screen',
  w16: number,
  mat: StyleMaterials,
): readonly LocalBoxDraft[] => {
  if (kind === 'barrel_rack') return barrelRackBoxes(w16, mat);
  if (kind === 'display_case') return displayCaseBoxes(w16, mat);
  if (kind === 'holo_screen') return holoScreenBoxes(w16, mat);
  if (kind === 'wardrobe') return wardrobeBoxes(w16, mat);
  return cabinetBoxes(w16, mat);
};

export const buildCeilingLightBoxes = (
  kind: 'pendant' | 'chandelier',
  mat: StyleMaterials,
  dropBlocks?: number,
): readonly LocalBoxDraft[] => {
  const em = mat.emissiveColor;
  if (kind === 'pendant') {
    const topY = Math.max(12.0, Math.round((dropBlocks ?? 0.75) * 16 * 10) / 10);
    const canopyBot = topY - 0.8;
    return toBoxes([
      ['canopy', 6.5, canopyBot, 6.5, 9.5, topY, 9.5, mat.metal],
      ['chain', 7.5, 5.6, 7.5, 8.5, canopyBot, 8.5, mat.metal],
      ['cap', 5.8, 4.6, 5.8, 10.2, 5.6, 10.2, mat.metal],
      emRow('globe', 6.2, 1.0, 6.2, 9.8, 4.6, 9.8, em),
      ['finial', 6.8, 0.2, 6.8, 9.2, 1.0, 9.2, mat.metal],
    ]);
  }
  const topY = Math.max(16.0, Math.round((dropBlocks ?? 1.0) * 16 * 10) / 10);
  const canopyBot = topY - 1.0;
  return toBoxes([
    ['canopy', 6.0, canopyBot, 6.0, 10.0, topY, 10.0, mat.metal],
    ['chain', 7.4, 5.0, 7.4, 8.6, canopyBot, 8.6, mat.metal],
    ['arm_x', 2.0, 4.0, 7.3, 14.0, 5.0, 8.7, mat.metal],
    ['arm_z', 7.3, 4.0, 2.0, 8.7, 5.0, 14.0, mat.metal],
    emRow('lamp_w', 2.0, 5.0, 7.1, 3.8, 7.6, 8.9, em),
    emRow('lamp_e', 12.2, 5.0, 7.1, 14.0, 7.6, 8.9, em),
    emRow('lamp_n', 7.1, 5.0, 2.0, 8.9, 7.6, 3.8, em),
    emRow('lamp_s', 7.1, 5.0, 12.2, 8.9, 7.6, 14.0, em),
  ]);
};
