import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES } from '../../../model/scene';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { ParsedBlockState } from '../../../project/structure/state';
import { CARDINALS, DIRS6, OPPOSITE } from '../spatial';
import type { BlockDescriptor, BlockRenderLayer } from '../contract';

export interface LocalBoxSpec {
  readonly from: Vec3;
  readonly to: Vec3;
  readonly role?: 'front' | 'top' | 'bottom' | 'side';
  readonly emissive?: boolean;
  readonly layer?: BlockRenderLayer;
  readonly tileOverride?: string;
  readonly exclude?: boolean;
  readonly skipMask?: number;
}

export const MASK_D = CUBE_FACE_FRAMES.down.bit;

export const MASK_U = CUBE_FACE_FRAMES.up.bit;

export const MASK_UD = MASK_D | MASK_U;

const PART_AXES = [0, 1, 2] as const;
type Corner = [number, number, number];
const slabPart = (box: LocalBoxSpec, from: Corner, to: Corner): LocalBoxSpec => {
  if (!box.skipMask) return { ...box, from, to };
  const cut = (from[1] !== box.from[1] ? MASK_D : 0) | (to[1] !== box.to[1] ? MASK_U : 0);
  return { ...box, from, to, skipMask: box.skipMask & ~cut };
};
const appendVisible = (
  result: LocalBoxSpec[],
  boxes: readonly LocalBoxSpec[],
  box: LocalBoxSpec,
  start: number,
): void => {
  for (let j = start; j < boxes.length; j++) {
    const cutter = boxes[j]!;
    if (PART_AXES.some((i) => box.to[i] <= cutter.from[i] || box.from[i] >= cutter.to[i])) continue;
    const from: Corner = [...box.from],
      to: Corner = [...box.to];
    for (const i of PART_AXES) {
      if (from[i] < cutter.from[i]) {
        const end: Corner = [...to];
        end[i] = cutter.from[i];
        appendVisible(result, boxes, slabPart(box, [...from], end), j + 1);
        from[i] = end[i];
      }
      if (to[i] > cutter.to[i]) {
        const begin: Corner = [...from];
        begin[i] = cutter.to[i];
        appendVisible(result, boxes, slabPart(box, begin, [...to]), j + 1);
        to[i] = begin[i];
      }
    }
    return;
  }
  result.push(box);
};
export const partitionBoxes = (boxes: readonly LocalBoxSpec[]): LocalBoxSpec[] => {
  const result: LocalBoxSpec[] = [];
  for (let i = 0; i < boxes.length; i++) appendVisible(result, boxes, boxes[i]!, i + 1);
  return result;
};

// Cut the contact area out of each face in its own plane. Extruding the
// cutters through that box lets the same partitioner handle both operations.
export function exposedBoxFaces(boxes: readonly LocalBoxSpec[]) {
  const parts = partitionBoxes(boxes);
  const faces: LocalBoxSpec[] = [];
  for (const box of parts) {
    for (const dir of DIRS6) {
      const {
        bit,
        axes: [axis],
        normalSign,
      } = CUBE_FACE_FRAMES[dir];
      if ((box.skipMask ?? 0) & bit) continue;
      const plane = normalSign > 0 ? box.to[axis] : box.from[axis];
      const cuts: LocalBoxSpec[] = [];
      for (const part of parts) {
        if ((normalSign > 0 ? part.from[axis] : part.to[axis]) !== plane) continue;
        const from: Corner = [...part.from],
          to: Corner = [...part.to];
        from[axis] = box.from[axis];
        to[axis] = box.to[axis];
        cuts.push({ from, to });
      }
      const first = faces.length;
      appendVisible(faces, cuts, box, 0);
      for (let i = first; i < faces.length; i++) faces[i] = { ...faces[i]!, skipMask: 63 ^ bit };
    }
  }
  return faces;
}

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

export interface OrientedPrismQuad {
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

// Preserve the historical slice emission order: canonical axis pairs, negative side first.
export const setVec3 = (out: [number, number, number], x: number, y: number, z: number): void => {
  out[0] = x;
  out[1] = y;
  out[2] = z;
};

export const fenceBoxes = (props: Readonly<Record<string, string>>): readonly LocalBoxSpec[] => {
  const boxes: LocalBoxSpec[] = [{ from: [6, 0, 6], to: [10, 16, 10] }];
  for (const facing of CARDINALS) {
    if (props[facing] !== 'true') continue;
    boxes.push(armBox(facing, 1, 2, 6, 9, true), armBox(facing, 1, 2, 12, 15, true));
  }
  return boxes;
};

/** Arm of a cross post, half-width `armR`, from the cell edge to `inner` px from the centre. */
const armBox = (
  facing: CardinalFacing,
  armR: number,
  inner: number,
  y0: number,
  y1: number,
  skip: boolean,
): LocalBoxSpec => {
  const {
    axes: [axis],
    normalSign,
    opposite,
  } = CUBE_FACE_FRAMES[facing];
  const from: [number, number, number] = [8 - armR, y0, 8 - armR];
  const to: [number, number, number] = [8 + armR, y1, 8 + armR];
  from[axis] = normalSign > 0 ? 8 + inner : 0;
  to[axis] = normalSign > 0 ? 16 : 8 - inner;
  return skip ? { from, to, skipMask: CUBE_FACE_FRAMES[opposite].bit } : { from, to };
};

export const ironBarsBoxes = (props: Readonly<Record<string, string>>): readonly LocalBoxSpec[] => {
  const boxes: LocalBoxSpec[] = [{ from: [7, 0, 7], to: [9, 16, 9] }];
  for (const dir of CARDINALS)
    if (props[dir] === 'true') boxes.push(armBox(dir, 1, 1, 0, 16, true));
  return boxes;
};

const wallArmHeight = (prop: string | undefined): number =>
  prop === 'tall' ? 16 : prop === 'low' ? 14 : 0;

/** Minecraft wall: the 8px post when `up` is not false,
 * arms 6px wide reaching the centre, 14px high (`low`) or 16px (`tall`).
 */
export const wallBoxes = (props: Readonly<Record<string, string>>): readonly LocalBoxSpec[] => {
  const post = props.up !== 'false';
  const boxes: LocalBoxSpec[] = post ? [{ from: [4, 0, 4], to: [12, 16, 12] }] : [];
  for (const dir of CARDINALS) {
    const h = wallArmHeight(props[dir]);
    if (h === 0) continue;
    boxes.push(
      armBox(dir, 3, post ? 4 : 0, 0, h, post || wallArmHeight(props[OPPOSITE[dir]]) >= h),
    );
  }
  return boxes;
};

export const declaredBoxes: ShapeBuilder = (desc, _parsed, facing, _glow, trimTile) =>
  desc.boxes.map((box) =>
    rotateBox(
      {
        from: box.from,
        to: box.to,
        layer: box.layer,
        role: box.role,
        tileOverride: box.trim ? trimTile : box.surface,
        exclude: box.exclude,
        skipMask: box.skip_mask,
      },
      facing,
    ),
  );

/** A 3-unit rod through the cell along the state's block axis; upright without one. */
export const postBox = (axis: string | undefined): LocalBoxSpec => {
  const along = axis === 'x' ? 0 : axis === 'z' ? 2 : 1;
  const from: [number, number, number] = [6.5, 6.5, 6.5];
  const to: [number, number, number] = [9.5, 9.5, 9.5];
  from[along] = 0;
  to[along] = 16;
  return { from, to };
};

export const panel = [{ from: [0, 0, 14], to: [16, 16, 16] }] as const;

export const sheet = [{ from: [0, 0, 0], to: [16, 1, 16] }] as const;

// Bare and double slabs occupy the full cell; only explicit top/bottom states are half-height.
export const slabBoxSpec = (p: Readonly<Record<string, string>>): LocalBoxSpec => ({
  from: [0, p.type === 'top' ? 8 : 0, 0],
  to: [16, p.type === 'bottom' ? 8 : 16, 16],
});

export type ShapeBuilder = (
  d: BlockDescriptor,
  p: ParsedBlockState,
  f: CardinalFacing,
  g: boolean,
  trimTile: string,
) => readonly LocalBoxSpec[];
