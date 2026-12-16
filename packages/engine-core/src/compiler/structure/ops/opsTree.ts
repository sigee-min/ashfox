import type { BlockState } from '../../../project/structure/block';
import type {
  IntVec3,
  StructureCanopyOp,
  StructureLimbOp,
} from '../../../project/structure/contract';

import { applyFrame, transformBlockState } from '../weather/weathering';
import { defineOpHandler, type StructureOpContext, type StructureOpHandler } from './opContext';

/**
 * Deterministic pure-integer organic voxel ops for block-structure trees. Every coordinate,
 * radius and noise decision is integer arithmetic over authored values and the unit seed, so
 * repeated compiles emit byte-identical grids.
 */

const MAX_LIMB_RADIUS = 12;
const MAX_CANOPY_RADIUS = 24;
const MAX_DROOP = 32;

type TreeOpKind = 'limb' | 'canopy';

/** Integer round-half-up of `num / den` for `den > 0`. */
const idivRound = (num: number, den: number): number => Math.floor((2 * num + den) / (2 * den));

/** Deterministic unsigned 32-bit lattice hash (integer-only avalanche). */
const cellHash = (seed: number, x: number, y: number, z: number, salt: number): number => {
  let h =
    (Math.imul(seed | 0, 1442695041) ^
      Math.imul(x, 374761393) ^
      Math.imul(y, 668265263) ^
      Math.imul(z, 2147483647) ^
      Math.imul(salt, 1274126177)) >>>
    0;
  h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
};

const chebyshev = (a: IntVec3, b: IntVec3): number =>
  Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), Math.abs(b[2] - a[2]));

/**
 * Integer point `i / n` on the quadratic Bezier that interpolates `m` at `t = 1/2` (control
 * `2m - (p0 + p1) / 2`), linear when `m` is absent. With even `n` the midpoint step is exact.
 */
const pathPoint = (p0: IntVec3, p1: IntVec3, m: IntVec3 | null, i: number, n: number): IntVec3 => {
  if (!m) {
    const lin = (k: 0 | 1 | 2): number => p0[k] + idivRound(i * (p1[k] - p0[k]), n);
    return [lin(0), lin(1), lin(2)];
  }
  const b = i * (n - i);
  const [a, c] = [(n - i) * (n - i) - b, i * i - b];
  const quad = (k: 0 | 1 | 2): number => idivRound(a * p0[k] + 4 * b * m[k] + c * p1[k], n * n);
  return [quad(0), quad(1), quad(2)];
};

const readRadius = (ctx: StructureOpContext, value: number, name: string, max: number): number => {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    ctx.fail('structure.syntax', `${name} must be an integer in 0..${max}, got ${value}`);
  }
  return value;
};

type Axis = 0 | 1 | 2;

const dominantAxis = (from: IntVec3, to: IntVec3): Axis => {
  const [ax, ay, az] = [to[0] - from[0], to[1] - from[1], to[2] - from[2]].map(Math.abs);
  return ay! >= ax! && ay! >= az! ? 1 : ax! >= az! ? 0 : 2;
};

/**
 * Adds the integer disc `u^2 + v^2 <= r^2 + r` (r = 0 is one voxel) around `c`, spanning the
 * two axes perpendicular to the limb's dominant `axis`, so segment ends never overshoot.
 */
interface LimbCell {
  readonly at: IntVec3;
  readonly axis: Axis;
}
type LimbCells = Map<string, LimbCell>;
const stampDisc = (cells: LimbCells, c: IntVec3, r: number, axis: Axis): void => {
  const limit = r * r + r;
  const [ua, va] = axis === 1 ? [0, 2] : axis === 0 ? [1, 2] : [0, 1];
  for (let dv = -r; dv <= r; dv += 1) {
    for (let du = -r; du <= r; du += 1) {
      if (du * du + dv * dv > limit) continue;
      const p: [number, number, number] = [c[0], c[1], c[2]];
      p[ua] += du;
      p[va] += dv;
      cells.set(p.join(','), { at: p, axis });
    }
  }
};

const compareCells = (a: IntVec3, b: IntVec3): number => a[1] - b[1] || a[2] - b[2] || a[0] - b[0];

/** Bark logs without an explicit `axis` follow the limb's dominant direction. */
const limbBlockState = (
  ctx: StructureOpContext,
  state: BlockState,
  direction: Axis,
): BlockState => {
  if (
    !ctx.state.catalog.blocks.get(state.block)?.value.tags.some((t) => t === 'bark') ||
    state.axis !== undefined
  )
    return state;
  const axis = (['x', 'y', 'z'] as const)[direction];
  return { ...state, axis };
};

/**
 * Fails before any path or cell allocation unless every authored limb point is a safe integer
 * that lands inside the grid, which bounds the rasterized span by the grid extent.
 */
const assertLimbPointsInBounds = (ctx: StructureOpContext, points: readonly IntVec3[]): void => {
  const [w, h, d] = ctx.state.size;
  for (const local of points) {
    if (!local.every(Number.isSafeInteger)) {
      ctx.fail('structure.out-of-bounds', `limb point (${local.join(', ')}) is not a safe integer`);
    }
    const [x, y, z] = applyFrame(local, ctx.frame);
    if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) {
      ctx.fail('structure.out-of-bounds', `limb point (${x}, ${y}, ${z}) outside grid`);
    }
  }
};

// Bridge diagonal samples by face steps so a single-voxel twig remains attached.
// Rise before reaching out, and settle descending roots onto the lower row first.
const bridgeSamples = (cells: LimbCells, a: IntVec3, b: IntVec3, axis: Axis): void => {
  const p: [number, number, number] = [...a];
  for (const k of [1, 0, 2] as const) {
    while (p[k] !== b[k]) {
      p[k] += Math.sign(b[k] - p[k]);
      const key = p.join(',');
      if (!cells.has(key)) cells.set(key, { at: [...p], axis });
    }
  }
};

const handleLimbOp = (ctx: StructureOpContext, op: StructureLimbOp): void => {
  const from = ctx.evalVec3(op.from);
  const to = ctx.evalVec3(op.to);
  const mid = op.mid ? ctx.evalVec3(op.mid) : null;
  assertLimbPointsInBounds(ctx, mid ? [from, mid, to] : [from, to]);
  const r0 = readRadius(ctx, ctx.evalScalar(op.radius), 'limb radius', MAX_LIMB_RADIUS);
  const r1 =
    op.endRadius !== undefined
      ? readRadius(ctx, ctx.evalScalar(op.endRadius), 'limb end_radius', MAX_LIMB_RADIUS)
      : r0;
  const span = mid ? chebyshev(from, mid) + chebyshev(mid, to) : chebyshev(from, to);
  const steps = Math.max(1, span * (mid ? 2 : 1));
  const cells: LimbCells = new Map();
  let prev = from;
  for (let i = 0; i <= steps; i++) {
    const at = pathPoint(from, to, mid, i, steps);
    const before = pathPoint(from, to, mid, Math.max(0, i - 2), steps);
    const after = pathPoint(from, to, mid, Math.min(steps, i + 2), steps);
    const axis = dominantAxis(before, after);
    bridgeSamples(cells, prev, at, axis);
    stampDisc(cells, at, r0 + idivRound(i * (r1 - r0), steps), axis);
    prev = at;
  }
  for (const { at: local, axis } of [...cells.values()].sort((a, b) => compareCells(a.at, b.at))) {
    const pos = applyFrame(local, ctx.frame);
    const res = ctx.resolvePalette(op.block, pos);
    const state = res.assetAlias ? res.state : limbBlockState(ctx, res.state, axis);
    ctx.putVoxel(pos, transformBlockState(state, ctx.frame), res.assetAlias);
  }
};

interface CanopyShape {
  readonly radii: IntVec3;
  /** `rx^2 * ry^2 * rz^2`: the integer ellipsoid boundary. */
  readonly bound: number;
  readonly density: number;
  readonly hollow: number;
  readonly droop: number;
}

/** Integer-normalised ellipsoid metric: `q / bound = (dx/rx)^2 + (dy/ry)^2 + (dz/rz)^2`. */
const ellipsoidQ = ([rx, ry, rz]: IntVec3, dx: number, dy: number, dz: number): number =>
  dx * dx * ry * ry * rz * rz + dy * dy * rx * rx * rz * rz + dz * dz * rx * rx * ry * ry;

const readPercent = (ctx: StructureOpContext, value: number, name: string, max: number): number => {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    ctx.fail('structure.syntax', `canopy ${name} must be an integer percent in 0..${max}`);
  }
  return value;
};

const readCanopyShape = (ctx: StructureOpContext, op: StructureCanopyOp): CanopyShape => {
  const radii = ctx.evalVec3(op.radii);
  for (const r of radii) {
    if (r < 1 || r > MAX_CANOPY_RADIUS) {
      ctx.fail('structure.syntax', `canopy radii must be in 1..${MAX_CANOPY_RADIUS}, got ${r}`);
    }
  }
  const density =
    op.density !== undefined ? readPercent(ctx, ctx.evalScalar(op.density), 'density', 100) : 82;
  if (density < 1) ctx.fail('structure.syntax', 'canopy density must be at least 1');
  return {
    radii,
    bound: radii[0] * radii[0] * radii[1] * radii[1] * radii[2] * radii[2],
    density,
    hollow: op.hollow !== undefined ? readPercent(ctx, ctx.evalScalar(op.hollow), 'hollow', 95) : 0,
    droop:
      op.droop !== undefined
        ? readRadius(ctx, ctx.evalScalar(op.droop), 'canopy droop', MAX_DROOP)
        : 0,
  };
};

/**
 * Keeps one ellipsoid cell: the core is solid, the outer shell (`dist > 0.75 r`) and a thin
 * irregular fringe (`dist <= 1.15 r`) are thinned by seeded noise, and the hollow core keeps
 * clustered 2x2x2 negative-space pockets.
 */
const keepCanopyCell = (shape: CanopyShape, q: number, hash: number, pocket: number): boolean => {
  const scaled = q * 10000;
  if (scaled > shape.bound * 13225) return false;
  if (scaled > shape.bound * 10000) return hash % 100 < Math.floor(shape.density / 3);
  if (scaled > shape.bound * 5625) return hash % 100 < shape.density;
  const h = shape.hollow;
  return !(h > 0 && scaled < shape.bound * h * h && pocket % 100 < 65);
};

// The same sky column remains open across overlapping layers. Keep attachment
// cells and the authored dense core intact even for very small crowns.
const canopyGap = (shape: CanopyShape, seed: number, p: IntVec3, q: number): boolean => {
  if (shape.hollow === 0 || q * 4 < shape.bound) return false;
  return cellHash(seed, p[0], 0, p[2], 73) % 1000 < shape.hollow * 2;
};

const canopyCells = (shape: CanopyShape, center: IntVec3, seed: number): Map<string, IntVec3> => {
  const ext = shape.radii.map((r) => r + Math.max(1, Math.floor(r / 6)));
  const cells = new Map<string, IntVec3>();
  for (let dy = -ext[1]!; dy <= ext[1]!; dy += 1) {
    for (let dz = -ext[2]!; dz <= ext[2]!; dz += 1) {
      for (let dx = -ext[0]!; dx <= ext[0]!; dx += 1) {
        const p: IntVec3 = [center[0] + dx, center[1] + dy, center[2] + dz];
        const hash = cellHash(seed, p[0], p[1], p[2], 17);
        const pocket = cellHash(seed, p[0] >> 1, p[1] >> 1, p[2] >> 1, 29);
        const q = ellipsoidQ(shape.radii, dx, dy, dz);
        if (!canopyGap(shape, seed, p, q) && keepCanopyCell(shape, q, hash, pocket)) {
          cells.set(p.join(','), p);
        }
      }
    }
  }
  return cells;
};

/** Hangs seeded curtains of length `1..droop` under the outer-ring columns of the crown. */
const addDroopCurtains = (
  cells: Map<string, IntVec3>,
  shape: CanopyShape,
  center: IntVec3,
  seed: number,
): void => {
  if (shape.droop === 0) return;
  const lowest = new Map<string, IntVec3>();
  for (const p of cells.values()) {
    const key = `${p[0]},${p[2]}`;
    const prev = lowest.get(key);
    if (!prev || p[1] < prev[1]) lowest.set(key, p);
  }
  const [rx, , rz] = shape.radii;
  for (const low of lowest.values()) {
    const [dx, dz] = [low[0] - center[0], low[2] - center[2]];
    if ((dx * dx * rz * rz + dz * dz * rx * rx) * 2 < rx * rx * rz * rz) continue;
    const hash = cellHash(seed, low[0], 0, low[2], 41);
    if (hash % 100 >= 55) continue;
    const length = 1 + ((hash >>> 8) % shape.droop);
    for (let k = 1; k <= length; k += 1) {
      const p: IntVec3 = [low[0], low[1] - k, low[2]];
      cells.set(p.join(','), p);
    }
  }
};

const assertCoreInBounds = (ctx: StructureOpContext, center: IntVec3, radii: IntVec3): void => {
  const [w, h, d] = ctx.state.size;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const local: IntVec3 = [
          center[0] + sx * radii[0],
          center[1] + sy * radii[1],
          center[2] + sz * radii[2],
        ];
        const [x, y, z] = applyFrame(local, ctx.frame);
        if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) {
          ctx.fail('structure.out-of-bounds', `canopy core (${x}, ${y}, ${z}) outside grid`);
        }
      }
    }
  }
};

/** Writes leaves only into empty, non-carved cells; fringe/curtain cells beyond the grid clip. */
const writeCanopyCell = (ctx: StructureOpContext, block: string, pos: IntVec3): void => {
  const [w, h, d] = ctx.state.size;
  const [x, y, z] = pos;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return;
  const index = (y * d + z) * w + x;
  const { voxels, protectedAir, carvedAir } = ctx.state;
  if (voxels[index]! > 0 || protectedAir[index] || carvedAir[index]) return;
  const res = ctx.resolvePalette(block, pos);
  ctx.putVoxel(pos, transformBlockState(res.state, ctx.frame), res.assetAlias);
};

const handleCanopyOp = (ctx: StructureOpContext, op: StructureCanopyOp): void => {
  const center = ctx.evalVec3(op.center);
  const shape = readCanopyShape(ctx, op);
  assertCoreInBounds(ctx, center, shape.radii);
  const cells = canopyCells(shape, center, ctx.state.seed);
  addDroopCurtains(cells, shape, center, ctx.state.seed);
  for (const local of [...cells.values()].sort(compareCells)) {
    writeCanopyCell(ctx, op.block, applyFrame(local, ctx.frame));
  }
  const worldCenter = applyFrame(center, ctx.frame);
  const [w, , d] = ctx.state.size;
  const resolved = ctx.resolvePalette(op.block, worldCenter);
  const extent =
    ctx.frame.rotate === 90 || ctx.frame.rotate === 270
      ? ([shape.radii[2], shape.radii[1], shape.radii[0]] as const)
      : shape.radii;
  ctx.state.crownLobes.push({
    center: [
      worldCenter[0] - w * 0.5 + 0.5,
      worldCenter[1] - ctx.state.groundY + 0.5,
      worldCenter[2] - d * 0.5 + 0.5,
    ],
    extent,
    species: resolved.state.block,
    density: shape.density / 100,
    droopM: shape.droop,
  });
};

export const TREE_OP_HANDLERS: Readonly<Record<TreeOpKind, StructureOpHandler>> = {
  limb: defineOpHandler<'limb'>(handleLimbOp),
  canopy: defineOpHandler<'canopy'>(handleCanopyOp),
};
