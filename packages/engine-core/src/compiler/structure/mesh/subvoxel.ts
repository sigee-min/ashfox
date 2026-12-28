import { readCell } from '../bricks';
import {
  declaredBoxes,
  fenceBoxes,
  ironBarsBoxes,
  panel,
  post,
  type ShapeBuilder,
  sheet,
  slabBoxSpec,
  wallBoxes,
  bx,
  em,
  type LocalBoxSpec,
  MASK_D,
  MASK_U,
  MASK_UD,
  partitionBoxes,
  rotateBox,
} from './shapes';
import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES } from '../../../model/scene';
import { SourceFailureError } from '../../../project/source/failure';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { ParsedBlockState } from '../../../project/structure/state';
import type { StructureGrid, StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { nativeVoxelAt, positiveWallCoordinate } from '../spatial';
import type { BlockDescriptor, BlockRenderLayer } from '../tiles';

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
  return {
    alongX,
    tx: alongX ? 1 : 0,
    tz: alongX ? 0 : 1,
    len: op.to[u] - op.from[u] + 1,
  };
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
  const v = readCell(grid.voxels,idx);
  return v > 0 && (grid.customTags.get(idx) ?? null) === null && descriptors[v]!.solidOpaque;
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
  if ((grid.customTags.get(i) ?? null) !== null) return false;
  const v = readCell(grid.voxels,i);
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

const DOOR_LEAF_THICKNESS = 3;
const DOOR_RECESS_DEPTH = 4;
const DOOR_LEAF_Z0 = 16 - DOOR_RECESS_DEPTH - DOOR_LEAF_THICKNESS;
const DOOR_LEAF_Z1 = 16 - DOOR_RECESS_DEPTH;
/** The closed slot stays fixed while the leaf rotates around its hinge. */
export const DOOR_LEAF_CENTER = (DOOR_LEAF_Z0 + DOOR_LEAF_Z1) / 2;

export const isRecessedOpeningShape = (shape: BlockDescriptor['shape']): boolean =>
  shape === 'pane' || shape === 'door';

export const openingRecessDepth = (op: StructureOpeningMeta, recessDepth: number): number =>
  op.kind === 'door' ? Math.min(recessDepth, DOOR_RECESS_DEPTH) : recessDepth;

/**
 * Open door leaf: a quarter turn about the hinge post. In the north frame the closed leaf lies
 * along x at z `DOOR_LEAF_Z0..DOOR_LEAF_Z1` (recessed behind the exterior reveal); the hinge is at
 * x = 0 (left) or x = 16 (right), and the open leaf runs along z on that side, x 0..3 or 13..16.
 */
const openDoorLeaf = (spec: LocalBoxSpec, hingeLeft: boolean): LocalBoxSpec => {
  const [x0, y0, z0] = spec.from;
  const [x1, y1, z1] = spec.to;
  const inset = 16 - DOOR_LEAF_Z1;
  return hingeLeft
    ? {
        ...spec,
        from: [z0 - DOOR_LEAF_Z0, y0, DOOR_LEAF_Z1 - x1],
        to: [z1 - DOOR_LEAF_Z0, y1, DOOR_LEAF_Z1 - x0],
      }
    : {
        ...spec,
        from: [16 + DOOR_LEAF_Z0 - z1, y0, x0 - inset],
        to: [16 + DOOR_LEAF_Z0 - z0, y1, x1 - inset],
      };
};

/** Shifts a door box authored against z = 0 to the recessed leaf slot `DOOR_LEAF_Z0..DOOR_LEAF_Z1`. */
const toLeafSlot = (spec: LocalBoxSpec): LocalBoxSpec => ({
  ...spec,
  from: [spec.from[0], spec.from[1], spec.from[2] + DOOR_LEAF_Z0],
  to: [spec.to[0], spec.to[1], spec.to[2] + DOOR_LEAF_Z0],
});

/** Grid-local [0..16] corner of the hinge post of a recessed door, Minecraft `facing`/`hinge`. */
export const doorHingeCorner = (facing: CardinalFacing, hinge: string | undefined): Vec3 =>
  rotateBox(
    {
      from: [hinge === 'right' ? 16 : 0, 0, DOOR_LEAF_Z1],
      to: [hinge === 'right' ? 16 : 0, 0, DOOR_LEAF_Z1],
    },
    facing,
  ).from;

const doorParts = (desc: BlockDescriptor) => {
  if (!desc.doorParts)
    throw new SourceFailureError([
      {
        file: desc.front,
        code: 'structure.door',
        message: 'Missing door parts for ' + desc.front,
      },
    ]);
  return desc.doorParts;
};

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
    bx(0, 0, 0, 2.5, 16, DOOR_LEAF_THICKNESS, trim),
    bx(13.5, 0, 0, 16, 16, DOOR_LEAF_THICKNESS, trim),
    bx(2.5, 13.5, 0, 13.5, 16, DOOR_LEAF_THICKNESS, trim),
  ];
  if (props.half === 'upper') {
    raw.push(
      bx(2.5, 0, 0, 13.5, 2, DOOR_LEAF_THICKNESS, trim),
      bx(2.5, 2, 0.75, 13.5, 13.5, 2.25, window, 'cutout'),
      bx(7.25, 2, 0.5, 8.75, 13.5, 2.5, trim),
      bx(2.5, 7, 0.5, 13.5, 8.5, 2.5, trim),
    );
  } else {
    const hx = hingeLeft ? 11.5 : 3;
    raw.push(
      bx(2.5, 0, 0, 13.5, 2.5, DOOR_LEAF_THICKNESS, trim),
      bx(2.5, 2.5, 0.5, 13.5, 13.5, 2.5, panel),
      bx(hx, 12, -0.4, hx + 1.5, 14, DOOR_LEAF_THICKNESS + 0.4, handle),
    );
  }
  return partitionBoxes(raw).map((b) => {
    const leaf = toLeafSlot(b);
    return rotateBox(desc.doorOpen ? openDoorLeaf(leaf, hingeLeft) : leaf, facing);
  });
};

const HATCH_THICKNESS = 3;
/** The common centre line of the flat and upright slabs, in the facing frame. */
export const trapdoorPivot = (facing: CardinalFacing, top: boolean): Vec3 => {
  const half = HATCH_THICKNESS / 2;
  const point: Vec3 = [8, top ? 16 - half : half, 16 - half];
  return rotateBox({ from: point, to: point }, facing).from;
};

/** Minecraft trapdoor: closed on the `half` floor/ceiling, open against the side opposite `facing`. */
const trapdoorBoxes = (
  p: Readonly<Record<string, string>>,
  f: CardinalFacing,
): readonly LocalBoxSpec[] => [
  rotateBox(
    p.open === 'true'
      ? { from: [0, 0, 16 - HATCH_THICKNESS], to: [16, 16, 16] }
      : {
          from: [0, p.half === 'top' ? 16 - HATCH_THICKNESS : 0, 0],
          to: [16, p.half === 'top' ? 16 : HATCH_THICKNESS, 16],
        },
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

interface ShapeRecipeRequirements {
  readonly needsTrim: boolean;
  readonly needsGlow: boolean;
}

const REQ_NONE: ShapeRecipeRequirements = Object.freeze({
  needsTrim: false,
  needsGlow: false,
});

const REQ_TRIM: ShapeRecipeRequirements = Object.freeze({
  needsTrim: true,
  needsGlow: false,
});

const REQ_TRIM_GLOW: ShapeRecipeRequirements = Object.freeze({
  needsTrim: true,
  needsGlow: true,
});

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
  panel: recipe((_d, _p, f) => panel.map((b) => rotateBox(b, f))),
  trapdoor: recipe((_d, p, f) => trapdoorBoxes(p.properties, f)),
};

const missingShape = (shape: BlockDescriptor['shape']): never => {
  throw new Error(`Block shape "${shape}" has no sub-block box builder.`);
};

/** Declares which per-voxel context lookups a shape recipe consumes. */
