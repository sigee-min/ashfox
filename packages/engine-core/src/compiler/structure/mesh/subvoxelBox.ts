import { CUBE_FACE_FRAMES } from '../../../model/scene';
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

export const MASK_D = CUBE_FACE_FRAMES.down.bit;
export const MASK_U = CUBE_FACE_FRAMES.up.bit;
export const MASK_UD = MASK_D | MASK_U;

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

interface OrientedPrismQuad {
  readonly v0: Vec3;
  readonly v1: Vec3;
  readonly v2: Vec3;
  readonly v3: Vec3;
  readonly normal: Vec3;
  readonly uvs: readonly number[];
}

const addScaled3 = (p: Vec3, r: Vec3, rs: number, o: Vec3, os: number): Vec3 => [
  p[0] + r[0] * rs + o[0] * os,
  p[1] + r[1] * rs + o[1] * os,
  p[2] + r[2] * rs + o[2] * os,
];

const lerpVec3 = (a: Vec3, b: Vec3, t: number): Vec3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

const segPrismQuads = (
  a: Vec3,
  b: Vec3,
  segLen: number,
  axis: Vec3,
  right: Vec3,
  outN: Vec3,
  hw: number,
  depth: number,
  capStart: boolean,
  capEnd: boolean,
): readonly OrientedPrismQuad[] => {
  const c = (end: Vec3, s: number, d: number): Vec3 => addScaled3(end, right, s, outN, d);
  const w2 = hw * 2;
  const spanUv = (u: number, v: number) => [0, 0, u, 0, u, v, 0, v];
  const outUv = spanUv(segLen, w2);
  const sideUv = spanUv(segLen, depth);
  const capUv = spanUv(w2, depth);
  const q = (v0: Vec3, v1: Vec3, v2: Vec3, v3: Vec3, normal: Vec3, uvs: readonly number[]) => ({
    v0,
    v1,
    v2,
    v3,
    normal,
    uvs,
  });
  const quads: OrientedPrismQuad[] = [
    q(c(a, hw, depth), c(b, hw, depth), c(b, -hw, depth), c(a, -hw, depth), outN, outUv),
    q(c(a, hw, 0), c(b, hw, 0), c(b, hw, depth), c(a, hw, depth), right, sideUv),
    q(
      c(a, -hw, depth),
      c(b, -hw, depth),
      c(b, -hw, 0),
      c(a, -hw, 0),
      [-right[0], -right[1], -right[2]],
      sideUv,
    ),
  ];
  if (capStart) {
    quads.push(
      q(
        c(a, -hw, 0),
        c(a, hw, 0),
        c(a, hw, depth),
        c(a, -hw, depth),
        [-axis[0], -axis[1], -axis[2]],
        capUv,
      ),
    );
  }
  if (capEnd) {
    quads.push(q(c(b, -hw, depth), c(b, hw, depth), c(b, hw, 0), c(b, -hw, 0), axis, capUv));
  }
  return quads;
};

/**
 * Builds outward-wound segmented rectangular prism quads from `p0` to `p1` flush against
 * `outNormal` (omitting the hidden wall-facing back face), with UV.u aligned along `p0->p1`.
 */
export const buildOrientedPrismQuads = (
  p0: Vec3,
  p1: Vec3,
  outN: Vec3,
  halfWidth: number,
  depth: number,
): readonly OrientedPrismQuad[] => {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const dz = p1[2] - p0[2];
  const len = Math.hypot(dx, dy, dz);
  if (len <= 1e-4) return [];
  const axis: Vec3 = [dx / len, dy / len, dz / len];
  const rx = axis[1] * outN[2] - axis[2] * outN[1];
  const ry = axis[2] * outN[0] - axis[0] * outN[2];
  const rz = axis[0] * outN[1] - axis[1] * outN[0];
  const rLen = Math.hypot(rx, ry, rz);
  if (rLen <= 1e-4) return [];
  const right: Vec3 = [rx / rLen, ry / rLen, rz / rLen];
  const nSeg = Math.max(1, Math.ceil(len));
  const segLen = Math.min(1, len / nSeg);
  const out: OrientedPrismQuad[] = [];
  for (let i = 0; i < nSeg; i += 1) {
    const a = lerpVec3(p0, p1, i / nSeg);
    const b = lerpVec3(p0, p1, (i + 1) / nSeg);
    for (const q of segPrismQuads(
      a,
      b,
      segLen,
      axis,
      right,
      outN,
      halfWidth,
      depth,
      i === 0,
      i === nSeg - 1,
    )) {
      out.push(q);
    }
  }
  return out;
};
