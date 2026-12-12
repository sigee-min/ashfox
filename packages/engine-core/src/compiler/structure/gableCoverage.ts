import type { CardinalFacing } from '../../project/structure/contract';
import type { GableCellKey } from './contract';

export const gableCellKey = (dir: CardinalFacing, v: number, y: number, u: number): GableCellKey =>
  `${dir}:${v}:${y}:${u}`;
