import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { BlockRenderLayer } from '../tiles/blocks';

export interface LocalBoxSpec {
  readonly from: Vec3;
  readonly to: Vec3;
  readonly role?: 'front' | 'top' | 'bottom' | 'side';
  readonly emissive?: boolean;
  readonly layer?: BlockRenderLayer;
  readonly tileOverride?: string;
  readonly skipMask?: number;
}

export const MASK_UD = 48;
export const MASK_D = 32;
export const MASK_U = 16;

export const bx = (
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  tileOverride?: string,
  layer: BlockRenderLayer = 'opaque',
  skipMask = 0,
): LocalBoxSpec => ({
  from: [x0, y0, z0],
  to: [x1, y1, z1],
  layer,
  ...(tileOverride ? { tileOverride } : {}),
  ...(skipMask ? { skipMask } : {}),
});

export const em = (
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  tileOverride?: string,
  skipMask = 0,
): LocalBoxSpec => ({
  from: [x0, y0, z0],
  to: [x1, y1, z1],
  emissive: true,
  layer: 'emissive',
  ...(tileOverride ? { tileOverride } : {}),
  ...(skipMask ? { skipMask } : {}),
});

const rotatePointXZ = ([x, y, z]: Vec3, facing: CardinalFacing): Vec3 => {
  if (facing === 'east') return [16 - z, y, x];
  if (facing === 'south') return [16 - x, y, 16 - z];
  if (facing === 'west') return [z, y, 16 - x];
  return [x, y, z];
};

const normBounds = (a: Vec3, b: Vec3, extra?: Partial<LocalBoxSpec>): LocalBoxSpec => ({
  ...extra,
  from: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
  to: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
});

export const rotateBox = (spec: LocalBoxSpec, facing: CardinalFacing): LocalBoxSpec =>
  normBounds(rotatePointXZ(spec.from, facing), rotatePointXZ(spec.to, facing), spec);
