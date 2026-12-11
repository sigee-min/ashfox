import {
  toBoxes,
  type BoxRow,
  type JoinEdges,
  type LocalPropGeometry,
  type StyleMaterials,
} from './propsGeo';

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
