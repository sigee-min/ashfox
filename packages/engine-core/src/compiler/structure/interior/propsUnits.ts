import {
  toBoxes,
  type BoxRow,
  type LocalBoxDraft,
  type LocalPropGeometry,
  type StyleMaterials,
} from './propsGeo';

const emRow = (
  n: BoxRow[0],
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

export const buildChairGeometry = (mat: StyleMaterials): LocalPropGeometry => {
  const surfaceY16 = 8.9;
  const boxes = toBoxes([
    ['foot_fl', 3.1, 0, 3.1, 4.4, 1.0, 4.4, mat.metal],
    ['foot_fr', 11.6, 0, 3.1, 12.9, 1.0, 4.4, mat.metal],
    ['foot_bl', 3.1, 0, 11.6, 4.4, 1.0, 12.9, mat.metal],
    ['foot_br', 11.6, 0, 11.6, 12.9, 1.0, 12.9, mat.metal],
    [['leg_fl', 'caster'], 3, 1.0, 3, 4.5, 7, 4.5, mat.trim],
    [['leg_fr', 'caster'], 11.5, 1.0, 3, 13, 7, 4.5, mat.trim],
    [['leg_bl', 'caster'], 3, 1.0, 11.5, 4.5, 18.2, 13, mat.trim],
    [['leg_br', 'caster'], 11.5, 1.0, 11.5, 13, 18.2, 13, mat.trim],
    ['stretcher_l', 3.4, 2.5, 4.5, 4.1, 3.4, 11.5, mat.darkWood],
    ['stretcher_r', 11.9, 2.5, 4.5, 12.6, 3.4, 11.5, mat.darkWood],
    ['stretcher_f', 4.5, 2.5, 3.4, 11.5, 3.4, 4.1, mat.darkWood],
    ['stretcher_b', 4.5, 2.5, 11.9, 11.5, 3.4, 12.6, mat.darkWood],
    ['apron_f', 4.2, 6.2, 3.1, 11.8, 7.0, 3.8, mat.darkWood],
    ['seat', 2.5, 7, 2.5, 13.5, 8.3, 13.5, mat.wood],
    ['seat_pad', 3.1, 8.3, 3.1, 12.9, surfaceY16, 12.9, mat.fabric],
    ['slat_lo', 4.5, 10.6, 11.8, 11.5, 12.0, 12.8, mat.wood],
    ['slat_hi', 4.5, 14.4, 11.8, 11.5, 15.8, 12.8, mat.wood],
    ['splat_l', 5.4, 12.0, 11.9, 6.5, 14.4, 12.7, mat.darkWood],
    ['splat_c', 7.45, 12.0, 11.9, 8.55, 14.4, 12.7, mat.darkWood],
    ['splat_r', 9.5, 12.0, 11.9, 10.6, 14.4, 12.7, mat.darkWood],
    ['crest', 2.8, 16.6, 11.4, 13.2, 18.6, 13.2, mat.wood],
  ]);
  return { boxes, surfaceY16 };
};

export const buildCeilingLightBoxes = (
  kind: 'pendant' | 'chandelier',
  mat: StyleMaterials,
  dropBlocks?: number,
): readonly LocalBoxDraft[] => {
  const em = mat.emissiveColor;
  if (kind === 'pendant') {
    const topY = Math.max(6.4, (dropBlocks ?? 0.75) * 16);
    const canopyBot = topY - 0.8;
    return toBoxes([
      ['canopy', 6.5, canopyBot, 6.5, 9.5, topY, 9.5, mat.metal],
      ['chain', 7.5, 5.6, 7.5, 8.5, canopyBot, 8.5, mat.metal],
      ['cap', 5.8, 4.6, 5.8, 10.2, 5.6, 10.2, mat.metal],
      emRow('globe', 6.2, 1.0, 6.2, 9.8, 4.6, 9.8, em),
      ['finial', 6.8, 0.2, 6.8, 9.2, 1.0, 9.2, mat.metal],
    ]);
  }
  const topY = Math.max(8.6, (dropBlocks ?? 1.0) * 16);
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
