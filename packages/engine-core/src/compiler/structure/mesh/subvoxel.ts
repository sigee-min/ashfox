import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES } from '../../../model/scene';
import { SourceFailureError } from '../../../project/source/failure';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { ParsedBlockState } from '../../../project/structure/state';
import type { StructureGrid, StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { CARDINALS, nativeVoxelAt, OPPOSITE, positiveWallCoordinate } from '../spatial';
import type { BlockDescriptor, BlockRenderLayer } from '../tiles';

export interface LocalBoxSpec {
  readonly from: Vec3;
  readonly to: Vec3;
  readonly role?: 'front' | 'top' | 'bottom' | 'side';
  readonly emissive?: boolean;
  readonly layer?: BlockRenderLayer;
  readonly tileOverride?: string;
  readonly skipMask?: number;
}

const MASK_D = CUBE_FACE_FRAMES.down.bit;

const MASK_U = CUBE_FACE_FRAMES.up.bit;

const MASK_UD = MASK_D | MASK_U;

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
const partitionBoxes = (boxes: readonly LocalBoxSpec[]): LocalBoxSpec[] => {
  const result: LocalBoxSpec[] = [];
  for (let i = 0; i < boxes.length; i++) appendVisible(result, boxes, boxes[i]!, i + 1);
  return result;
};

const bx = (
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

const em = (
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

// Preserve the historical slice emission order: canonical axis pairs, negative side first.
export const setVec3 = (out: [number, number, number], x: number, y: number, z: number): void => {
  out[0] = x;
  out[1] = y;
  out[2] = z;
};

const fenceBoxes = (props: Readonly<Record<string, string>>): readonly LocalBoxSpec[] => {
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
const wallBoxes = (props: Readonly<Record<string, string>>): readonly LocalBoxSpec[] => {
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

const declaredBoxes: ShapeBuilder = (desc, _parsed, facing, _glow, trimTile) =>
  desc.boxes.map((box) =>
    rotateBox(
      {
        from: box.from,
        to: box.to,
        layer: box.layer,
        role: box.role,
        tileOverride: box.trim ? trimTile : box.surface,
        skipMask: box.skip_mask,
      },
      facing,
    ),
  );

const post = [{ from: [6.5, 0, 6.5], to: [9.5, 16, 9.5] }] as const;

const sheet = [{ from: [0, 0, 0], to: [16, 1, 16] }] as const;

// Bare and double slabs occupy the full cell; only explicit top/bottom states are half-height.
export const slabBoxSpec = (p: Readonly<Record<string, string>>): LocalBoxSpec => ({
  from: [0, p.type === 'top' ? 8 : 0, 0],
  to: [16, p.type === 'bottom' ? 8 : 16, 16],
});

type ShapeBuilder = (
  d: BlockDescriptor,
  p: ParsedBlockState,
  f: CardinalFacing,
  g: boolean,
  trimTile: string,
) => readonly LocalBoxSpec[];

interface ShapeRecipeRequirements {
  readonly needsTrim: boolean;
  readonly needsGlow: boolean;
}

const REQ_NONE: ShapeRecipeRequirements = Object.freeze({ needsTrim: false, needsGlow: false });

const REQ_TRIM: ShapeRecipeRequirements = Object.freeze({ needsTrim: true, needsGlow: false });

const REQ_TRIM_GLOW: ShapeRecipeRequirements = Object.freeze({ needsTrim: true, needsGlow: true });

interface ShapeRecipe {
  readonly requirements:
    ShapeRecipeRequirements | ((d: BlockDescriptor) => ShapeRecipeRequirements);
  readonly build: ShapeBuilder;
}

const recipe = (
  build: ShapeBuilder,
  requirements: ShapeRecipe['requirements'] = REQ_NONE,
): ShapeRecipe => ({ requirements, build });

const DYNAMIC_SHAPES: Partial<Record<BlockDescriptor['shape'], ShapeRecipe>> = {
  stair: recipe((_d, p, f) => stairBoxes(p.properties, f)),
  slab: recipe((_d, p) => [slabBoxSpec(p.properties)]),
  fence: recipe((_d, p) => fenceBoxes(p.properties)),
  wall: recipe((_d, p) => wallBoxes(p.properties)),
  pane: recipe(
    (d, p, _f, glow, t) =>
      d.glazed ? glassPaneBoxes(p, glow, t, d.front, d.paneGlow) : ironBarsBoxes(p.properties),
    (d) => (d.glazed ? REQ_TRIM_GLOW : REQ_NONE),
  ),
  sheet: recipe((d, p) => (d.clinging ? vineBoxes(p.properties) : sheet)),
  door: recipe((d, p, f, _g, t) => doorBoxes(d, p.properties, f, t), REQ_TRIM),
  boxes: recipe(declaredBoxes, (d) => (d.boxes.some((box) => box.trim) ? REQ_TRIM : REQ_NONE)),
  post: recipe(() => post),
  panel: recipe((_d, _p, f) => [rotateBox({ from: [0, 0, 14], to: [16, 16, 16] }, f)]),
  trapdoor: recipe((_d, p, f) => trapdoorBoxes(p.properties, f)),
};

const missingShape = (shape: BlockDescriptor['shape']): never => {
  throw new Error(`Block shape "${shape}" has no sub-block box builder.`);
};

/** Declares which per-voxel context lookups a shape recipe consumes. */
export const shapeRecipeRequirements = (desc: BlockDescriptor): ShapeRecipeRequirements => {
  const entry = DYNAMIC_SHAPES[desc.shape];
  if (!entry) return missingShape(desc.shape);
  return typeof entry.requirements === 'function' ? entry.requirements(desc) : entry.requirements;
};

/** Emits geometry from block state properties; connection directions are resolved by the solver. */
export const shapeBoxSpecs = (
  desc: BlockDescriptor,
  parsed: ParsedBlockState,
  facing: CardinalFacing,
  interiorGlow = false,
  trimTile = '',
): readonly LocalBoxSpec[] =>
  DYNAMIC_SHAPES[desc.shape]?.build(desc, parsed, facing, interiorGlow, trimTile) ??
  missingShape(desc.shape);

export const corbelStepSpecs = (
  dir: CardinalFacing,
  corbelTile: string,
  bracketTile?: string,
): readonly LocalBoxSpec[] => {
  const { axes, normalSign } = CUBE_FACE_FRAMES[dir];
  const alongX = axes[0] === 0;
  const inwardLow = normalSign > 0;
  const d0 = inwardLow ? 0 : 4;
  const d1 = inwardLow ? 12 : 16;
  const b0 = inwardLow ? 0 : 8;
  const b1 = inwardLow ? 8 : 16;
  const out: LocalBoxSpec[] = [
    alongX
      ? bx(d0, 9, 5.5, d1, 16, 10.5, corbelTile, 'opaque', MASK_U)
      : bx(5.5, 9, d0, 10.5, 16, d1, corbelTile, 'opaque', MASK_U),
  ];
  if (bracketTile && bracketTile !== corbelTile) {
    out.push(
      alongX
        ? bx(b0, 4, 6.5, b1, 9, 9.5, bracketTile, 'opaque', MASK_U)
        : bx(6.5, 4, b0, 9.5, 9, b1, bracketTile, 'opaque', MASK_U),
    );
  }
  return out;
};

export const chimneyCapSpecs = (
  collarTile: string,
  flueTile: string,
  onSlab: boolean,
): readonly LocalBoxSpec[] =>
  onSlab
    ? [
        bx(4, 8, 4, 12, 15, 12, flueTile, 'opaque', MASK_UD),
        bx(3.5, 14.5, 3.5, 12.5, 16, 12.5, flueTile, 'opaque', MASK_D),
      ]
    : [
        bx(2, 0, 2, 14, 3, 14, collarTile, 'opaque', MASK_D),
        bx(4, 3, 4, 12, 11, 12, flueTile, 'opaque', MASK_UD),
        bx(3.5, 11, 3.5, 12.5, 12.5, 12.5, flueTile, 'opaque', MASK_D),
      ];

export const windowMullionSpecs = (
  alongX: boolean,
  mullionTile: string,
): readonly LocalBoxSpec[] => [
  bx(
    alongX ? 7.4 : 6.8,
    0,
    alongX ? 6.8 : 7.4,
    alongX ? 8.6 : 9.2,
    16,
    alongX ? 9.2 : 8.6,
    mullionTile,
  ),
  alongX ? bx(0, 7.4, 6.8, 16, 8.6, 9.2, mullionTile) : bx(6.8, 7.4, 0, 9.2, 8.6, 16, mullionTile),
];

export const pilasterSpecs = (
  ox: -1 | 1,
  oz: -1 | 1,
  trimTile: string,
  depth = 2,
): readonly LocalBoxSpec[] => {
  const [ax0, az0] = [ox < 0 ? -depth : 16, oz < 0 ? -depth : 11];
  const [bx0, bz0] = [ox < 0 ? 0 : 11, oz < 0 ? -depth : 16];
  return [
    bx(ax0, 0, az0, ax0 + depth, 16, az0 + 5 + depth, trimTile),
    bx(bx0, 0, bz0, bx0 + 5, 16, bz0 + depth, trimTile),
  ];
};

export const writeOutwardBoxSpec = (
  out: {
    from: [number, number, number];
    to: [number, number, number];
    tileOverride?: string;
    layer?: BlockRenderLayer;
  },
  dir: CardinalFacing,
  d0: number,
  d1: number,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
  tileId: string,
  layer: BlockRenderLayer = 'opaque',
): void => {
  out.tileOverride = tileId;
  out.layer = layer;
  out.from[1] = y0;
  out.to[1] = y1;
  const {
    axes: [axis, u],
    normalSign,
  } = CUBE_FACE_FRAMES[dir];
  out.from[axis] = normalSign < 0 ? -d1 : positiveWallCoordinate(d0);
  out.to[axis] = normalSign < 0 ? -d0 : positiveWallCoordinate(d1);
  out.from[u] = u0;
  out.to[u] = u1;
};

export const writeStripSpec = (
  out: {
    from: [number, number, number];
    to: [number, number, number];
    tileOverride?: string;
    layer?: BlockRenderLayer;
  },
  dir: CardinalFacing,
  depth: number,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
  tileId: string,
  layer: BlockRenderLayer = 'opaque',
): void => writeOutwardBoxSpec(out, dir, 0, depth, u0, u1, y0, y1, tileId, layer);

const isTimberWallTile = ({ plank, plaster }: BlockDescriptor): boolean => plank || plaster;

const addUpperLevels = <T>(levels: Set<number>, items: readonly T[], yOf: (item: T) => number) => {
  if (items.length === 0) return;
  const minY = items.reduce((m, item) => Math.min(m, yOf(item)), yOf(items[0]!));
  for (const item of items) if (yOf(item) > minY) levels.add(yOf(item));
};

export const collectBeltCourseLevels = (grid: StructureGrid): readonly number[] => {
  const levels = new Set<number>();
  addUpperLevels(levels, grid.floors, (f) => f.y);
  addUpperLevels(levels, grid.rooms, (r) => r.from[1]);
  return [...levels].sort((a, b) => a - b);
};

export const openingSpan = (op: StructureOpeningMeta) => {
  const u = CUBE_FACE_FRAMES[op.wall].axes[1];
  const alongX = u === 0;
  return { alongX, tx: alongX ? 1 : 0, tz: alongX ? 0 : 1, len: op.to[u] - op.from[u] + 1 };
};

export const isSolidOpaqueAt = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const s = grid.size;
  if (x < 0 || x >= s[0] || y < 0 || y >= s[1] || z < 0 || z >= s[2]) return false;
  const idx = (y * s[2] + z) * s[0] + x;
  const v = grid.voxels[idx]!;
  return v > 0 && grid.customTags[idx] === null && descriptors[v]!.solidOpaque;
};

export const isTrueAirAt = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const s = grid.size;
  if (x < 0 || x >= s[0] || y < 0 || y >= s[1] || z < 0 || z >= s[2]) return true;
  const i = (y * s[2] + z) * s[0] + x;
  if (grid.customTags[i] !== null) return false;
  const v = grid.voxels[i]!;
  return v <= 0 || !descriptors[v]!.solidOpaque;
};

export const isTimberRoom = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  room: StructureRoomMeta,
): boolean => {
  const [x0, y0, z0] = room.from;
  const [x1, y1, z1] = room.to;
  const my = Math.min(y1 - 1, Math.max(y0 + 1, Math.floor((y0 + y1) / 2)));
  return [
    [x0, z0],
    [x1, z0],
    [x0 + 1, z0],
    [x0, z0 + 1],
    [x1, z1],
  ].some(([px, pz]) => {
    const v = nativeVoxelAt(grid, px!, my, pz!);
    return v > 0 && isTimberWallTile(descriptors[v]!);
  });
};

const stairStepBoxes = (
  shape: string,
  y0: number,
  y1: number,
  d: number,
): readonly LocalBoxSpec[] => {
  const depth = Math.min(16, Math.max(0, d));
  if (depth === 0 || y1 <= y0) return [];
  if (depth >= 16 || shape === 'straight') return [{ from: [0, y0, 0], to: [16, y1, depth] }];
  if (shape === 'outer_left') return [{ from: [0, y0, 0], to: [depth, y1, depth] }];
  if (shape === 'outer_right') return [{ from: [16 - depth, y0, 0], to: [16, y1, depth] }];
  if (shape === 'inner_left') {
    return [
      { from: [0, y0, 0], to: [16, y1, depth] },
      { from: [0, y0, depth], to: [depth, y1, 16] },
    ];
  }
  if (shape === 'inner_right') {
    return [
      { from: [0, y0, 0], to: [16, y1, depth] },
      { from: [16 - depth, y0, depth], to: [16, y1, 16] },
    ];
  }
  return [{ from: [0, y0, 0], to: [16, y1, depth] }];
};

const stairBoxes = (
  props: Readonly<Record<string, string>>,
  facing: CardinalFacing,
): readonly LocalBoxSpec[] => {
  const topHalf = props.half === 'top';
  const shape = props.shape ?? 'straight';
  const out: LocalBoxSpec[] = [];
  for (let i = 0; i < 4; i += 1) {
    const y0 = topHalf ? 12 - i * 4 : i * 4;
    const d = 16 - i * 4;
    for (const box of stairStepBoxes(shape, y0, y0 + 4, d)) out.push(rotateBox(box, facing));
  }
  return out;
};

/**
 * Open door leaf: a quarter turn about the hinge post. In the north frame the closed leaf lies
 * along x at z 13..16 (Minecraft: the side opposite `facing`); the hinge is at x = 0 (left) or
 * x = 16 (right), and the open leaf runs along z on that side, x 0..3 or 13..16.
 */
const openDoorLeaf = (spec: LocalBoxSpec, hingeLeft: boolean): LocalBoxSpec => {
  const [x0, y0, z0] = spec.from;
  const [x1, y1, z1] = spec.to;
  return hingeLeft
    ? { ...spec, from: [z0 - 13, y0, 16 - x1], to: [z1 - 13, y1, 16 - x0] }
    : { ...spec, from: [29 - z1, y0, x0], to: [29 - z0, y1, x1] };
};

/** Shifts a door box authored against z = 0 to the Minecraft leaf slot z 13..16. */
const toLeafSlot = (spec: LocalBoxSpec): LocalBoxSpec => ({
  ...spec,
  from: [spec.from[0], spec.from[1], spec.from[2] + 13],
  to: [spec.to[0], spec.to[1], spec.to[2] + 13],
});

/** Grid-local [0..16] corner of the hinge post of a door, Minecraft `facing`/`hinge`. */
export const doorHingeCorner = (facing: CardinalFacing, hinge: string | undefined): Vec3 =>
  rotateBox(
    { from: [hinge === 'right' ? 16 : 0, 0, 16], to: [hinge === 'right' ? 16 : 0, 0, 16] },
    facing,
  ).from;

const doorParts = (desc: BlockDescriptor) => {
  if (!desc.doorParts)
    throw new SourceFailureError([
      { file: desc.front, code: 'structure.door', message: 'Missing door parts for ' + desc.front },
    ]);
  return desc.doorParts;
};

export const doorPanelTile = (desc: BlockDescriptor) => doorParts(desc).panel;

const doorBoxes = (
  desc: BlockDescriptor,
  props: Readonly<Record<string, string>>,
  facing: CardinalFacing,
  trimTile: string,
): readonly LocalBoxSpec[] => {
  const { panel, window, handle, trim: frame } = doorParts(desc);
  const trim = frame ?? trimTile;
  const hingeLeft = props.hinge !== 'right';
  const raw: LocalBoxSpec[] = [
    bx(0, 0, 0, 2.5, 16, 3, trim),
    bx(13.5, 0, 0, 16, 16, 3, trim),
    bx(2.5, 13.5, 0, 13.5, 16, 3, trim),
  ];
  if (props.half === 'upper') {
    raw.push(
      bx(2.5, 0, 0, 13.5, 2, 3, trim),
      bx(2.5, 2, 0.75, 13.5, 13.5, 2.25, window, 'cutout'),
      bx(7.25, 2, 0.5, 8.75, 13.5, 2.5, trim),
      bx(2.5, 7, 0.5, 13.5, 8.5, 2.5, trim),
    );
  } else {
    const hx = hingeLeft ? 11.5 : 3;
    raw.push(
      bx(2.5, 0, 0, 13.5, 2.5, 3, trim),
      bx(2.5, 2.5, 0.5, 13.5, 13.5, 2.5, panel),
      bx(hx, 12, -0.4, hx + 1.5, 14, 3.4, handle),
    );
  }
  return partitionBoxes(raw).map((b) => {
    const leaf = toLeafSlot(b);
    return rotateBox(desc.doorOpen ? openDoorLeaf(leaf, hingeLeft) : leaf, facing);
  });
};

/** Minecraft trapdoor: closed on the `half` floor/ceiling, open against the side opposite `facing`. */
const trapdoorBoxes = (
  p: Readonly<Record<string, string>>,
  f: CardinalFacing,
): readonly LocalBoxSpec[] => [
  rotateBox(
    p.open === 'true'
      ? { from: [0, 0, 13], to: [16, 16, 16] }
      : { from: [0, p.half === 'top' ? 13 : 0, 0], to: [16, p.half === 'top' ? 16 : 3, 16] },
    f,
  ),
];

const VINE_FACES: readonly (readonly [string, LocalBoxSpec])[] = [
  ['north', { from: [0, 0, 0], to: [16, 16, 0.8] }],
  ['south', { from: [0, 0, 15.2], to: [16, 16, 16] }],
  ['east', { from: [15.2, 0, 0], to: [16, 16, 16] }],
  ['west', { from: [0, 0, 0], to: [0.8, 16, 16] }],
  ['up', { from: [0, 15.2, 0], to: [16, 16, 16] }],
];

/**
 * Minecraft vine: one thin leafy plane on each attached face (`north`..`up` = true). A vine with
 * no attached face draws all four sides, as Minecraft's vine blockstate does.
 */
const vineBoxes = (props: Readonly<Record<string, string>>): readonly LocalBoxSpec[] => {
  const on = VINE_FACES.filter(([k]) => props[k] === 'true').map(([, b]) => b);
  return on.length > 0 ? on : VINE_FACES.slice(0, 4).map(([, b]) => b);
};

const paneCullBox = (
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  tile: string,
  layer: BlockRenderLayer,
  glow: boolean,
): LocalBoxSpec =>
  glow ? em(x0, y0, z0, x1, y1, z1, tile) : bx(x0, y0, z0, x1, y1, z1, tile, layer);

const mullionSpan = (low: boolean, high: boolean): readonly [number, number] => [
  low ? 0 : 6.75,
  high ? 16 : 9.25,
];

const appendPaneMullions = (
  boxes: LocalBoxSpec[],
  n: boolean,
  s: boolean,
  e: boolean,
  w: boolean,
  trimTile: string,
): void => {
  const ew = e || w;
  const ns = n || s;
  const rx = ew && !ns ? 0.75 : 1.25;
  const rz = ns && !ew ? 0.75 : 1.25;
  boxes.push(bx(8 - rx, 0, 8 - rz, 8 + rx, 16, 8 + rz, trimTile));
  if (ew) {
    const [x0, x1] = mullionSpan(w, e);
    boxes.push(bx(x0, 7.25, 6.75, x1, 8.75, 9.25, trimTile));
  }
  if (ns) {
    const [z0, z1] = mullionSpan(n, s);
    boxes.push(bx(6.75, 7.25, z0, 9.25, 8.75, z1, trimTile));
  }
};

const glassPaneBoxes = (
  parsed: ParsedBlockState,
  glow: boolean,
  trimTile: string,
  paneTile: string,
  glowTile: string,
): readonly LocalBoxSpec[] => {
  const p = parsed.properties;
  const [n, s, e, w] = [
    p.north === 'true',
    p.south === 'true',
    p.east === 'true',
    p.west === 'true',
  ];
  const gTile = glow ? glowTile : paneTile;
  const g = (x0: number, z0: number, x1: number, z1: number) =>
    paneCullBox(x0, 0, z0, x1, 16, z1, gTile, 'cutout', glow);
  // An isolated pane is all glazing. A central mullion would enclose it entirely.
  if (!n && !s && !e && !w) return [g(7, 7, 9, 9)];
  const [x0, x1] = [w ? 0 : 7, e ? 16 : 9];
  const [z0, z1] = [n ? 0 : 7, s ? 16 : 9];
  const boxes: LocalBoxSpec[] = [];
  if (!e && !w) {
    boxes.push(g(7, z0, 9, z1));
  } else {
    boxes.push(g(x0, 7, x1, 9));
    if (n) boxes.push(g(7, 0, 9, 7));
    if (s) boxes.push(g(7, 9, 9, 16));
  }
  appendPaneMullions(boxes, n, s, e, w, trimTile);
  return partitionBoxes(boxes);
};
