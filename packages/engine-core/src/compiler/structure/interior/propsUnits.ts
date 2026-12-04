import {
  hashSeed01,
  toBoxes,
  type BoxRow,
  type JoinEdges,
  type LocalBoxDraft,
  type StyleMaterials,
} from './propsGeo';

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
  return toBoxes([
    ['fringe_n', 1, 0, 0.2, w16 - 1, 0.3, 1.0, mat.trim],
    ['fringe_s', 1, 0, d16 - 1.0, w16 - 1, 0.3, d16 - 0.2, mat.trim],
    ['border', 0.8, 0, 1.0, w16 - 0.8, 0.45, d16 - 1.0, mat.darkWood],
    ['field', 2.4, 0.15, 2.4, w16 - 2.4, 0.55, d16 - 2.4, mat.fabric],
    ['medallion', w16 / 2 - mw, 0.35, d16 / 2 - md, w16 / 2 + mw, 0.65, d16 / 2 + md, mat.accent],
  ]);
};

export const buildBedBoxes = (
  w16: number,
  d16: number,
  mat: StyleMaterials,
): readonly LocalBoxDraft[] =>
  toBoxes([
    ...cornerRows('leg', 1.2, w16 - 1.2, 1.2, d16 - 1.2, 1.8, 0, 3.0, mat.darkWood),
    ['frame', 1.0, 3.0, 1.0, w16 - 1.0, 6.2, d16 - 1.0, mat.wood],
    ['headboard', 0.6, 2.5, d16 - 3.2, w16 - 0.6, 17.5, d16 - 0.4, mat.darkWood],
    ['head_cap', 0.2, 17.5, d16 - 3.6, w16 - 0.2, 19.0, d16, mat.trim],
    ['footboard', 0.8, 3.0, 0.6, w16 - 0.8, 8.6, 2.2, mat.darkWood],
    ['mattress', 1.6, 6.2, 2.2, w16 - 1.6, 8.8, d16 - 3.2, 'plaster_cream'],
    ['blanket', 1.4, 6.4, 2.0, w16 - 1.4, 9.4, d16 - 9.5, mat.fabric],
    ['pillow', 3.0, 8.8, d16 - 8.2, w16 - 3.0, 11.2, d16 - 3.6, 'plaster_white'],
  ]);

export const buildNightstandBoxes = (mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    ...cornerRows('foot', 1.4, 14.6, 2.0, 15.0, 1.4, 0, 2.0, mat.metal),
    ['carcass', 1.0, 2.0, 2.0, 15.0, 11.2, 15.5, mat.darkWood],
    ['drawer', 1.8, 5.6, 1.3, 14.2, 10.2, 2.0, mat.wood],
    ['knob', 6.8, 7.4, 0.7, 9.2, 8.4, 1.3, mat.metal],
    ['top', 0.4, 11.2, 1.2, 15.6, 12.4, 16.0, mat.trim],
    ['lamp_base', 6.0, 12.4, 6.5, 10.0, 13.2, 10.5, mat.metal],
    ['lamp_stem', 7.4, 13.2, 7.9, 8.6, 15.0, 9.1, mat.metal],
    ['lamp_glow', 6.4, 15.0, 6.9, 9.6, 17.0, 10.1, mat.accent, 'emissive', mat.emissiveColor],
  ]);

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
