import { toBoxes, type LocalBoxDraft, type StyleMaterials } from './propsGeo';

export const buildBenchBoxes = (w16: number, mat: StyleMaterials): readonly LocalBoxDraft[] =>
  toBoxes([
    [['leg_l', 'caster'], 2.0, 0, 4.2, 3.8, 7.0, 11.8, mat.darkWood],
    [['leg_r', 'caster'], w16 - 3.8, 0, 4.2, w16 - 2.0, 7.0, 11.8, mat.darkWood],
    ['stretcher', 3.8, 2.4, 7.2, w16 - 3.8, 3.8, 8.8, mat.darkWood],
    ['seat', 0.8, 7.0, 3.2, w16 - 0.8, 8.6, 12.8, mat.wood],
    ['seat_trim', 0.6, 7.2, 3.0, w16 - 0.6, 8.2, 3.4, mat.trim],
  ]);
