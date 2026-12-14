import { toBoxes, type LocalPropGeometry, type StyleMaterials } from './propsGeo';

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
