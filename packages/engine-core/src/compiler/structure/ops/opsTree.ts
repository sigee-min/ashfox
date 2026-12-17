import type {
  IntVec3,
  StructureCanopyOp,
  StructureLimbOp,
} from '../../../project/structure/contract';
import type { Vec3Tuple } from '../../tree/crownLobes';
import { internGridState, resolveGridState } from '../tiles/blocks';
import { applyFrameFloat } from '../weather/weathering';
import { defineOpHandler, type StructureOpContext, type StructureOpHandler } from './opContext';

/**
 * Continuous subvoxel tree ops (`limb` and `canopy`). Records continuous centerline segments and
 * crown lobes for deterministic `TreeHierarchy` assembly without stamping integer voxels into
 * the live structure grid.
 */

const MAX_LIMB_RADIUS = 12;
const MAX_CANOPY_RADIUS = 24;
const MAX_DROOP = 32;

type TreeOpKind = 'limb' | 'canopy';

const readPositiveRadius = (
  ctx: StructureOpContext,
  value: number,
  name: string,
  max: number,
): number => {
  if (!Number.isFinite(value) || value <= 0 || value > max) {
    ctx.fail('structure.syntax', `${name} must be a positive number in (0, ${max}], got ${value}`);
  }
  return value;
};

const readBoundedFloat = (
  ctx: StructureOpContext,
  value: number,
  name: string,
  min: number,
  max: number,
): number => {
  if (!Number.isFinite(value) || value < min || value > max) {
    ctx.fail('structure.syntax', `${name} must be in ${min}..${max}, got ${value}`);
  }
  return value;
};

const gridToStructurePoint = (
  [gx, gy, gz]: Vec3Tuple,
  size: IntVec3,
  groundY: number,
): Vec3Tuple => [gx - size[0] * 0.5 + 0.5, gy - groundY, gz - size[2] * 0.5 + 0.5];

const assertLimbPointsInBounds = (ctx: StructureOpContext, points: readonly Vec3Tuple[]): void => {
  const [w, h, d] = ctx.state.size;
  for (const local of points) {
    if (!local.every(Number.isFinite)) {
      ctx.fail('structure.out-of-bounds', `limb point (${local.join(', ')}) is not finite`);
    }
    const [x, y, z] = applyFrameFloat(local, ctx.frame);
    if (x < -0.5 || x > w - 0.5 || y < -0.5 || y > h - 0.5 || z < -0.5 || z > d - 0.5) {
      ctx.fail('structure.out-of-bounds', `limb point (${x}, ${y}, ${z}) outside grid`);
    }
  }
};

const assertCanopyCoreInBounds = (
  ctx: StructureOpContext,
  center: Vec3Tuple,
  radii: Vec3Tuple,
): void => {
  const [w, h, d] = ctx.state.size;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const local: Vec3Tuple = [
          center[0] + sx * radii[0],
          center[1] + sy * radii[1],
          center[2] + sz * radii[2],
        ];
        const [x, y, z] = applyFrameFloat(local, ctx.frame);
        if (x < -1 || x > w || y < -1 || y > h || z < -1 || z > d) {
          ctx.fail('structure.out-of-bounds', `canopy core (${x}, ${y}, ${z}) outside grid`);
        }
      }
    }
  }
};

const roundCell = (pt: Vec3Tuple): IntVec3 => [
  Math.round(pt[0]),
  Math.round(pt[1]),
  Math.round(pt[2]),
];

const dominantAxis = (a: Vec3Tuple, b: Vec3Tuple): 'x' | 'y' | 'z' => {
  const [dx, dy, dz] = [Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), Math.abs(b[2] - a[2])];
  if (dy >= dx && dy >= dz) return 'y';
  return dx >= dz ? 'x' : 'z';
};

const handleLimbOp = (ctx: StructureOpContext, op: StructureLimbOp): void => {
  const fromLocal = ctx.evalVec3Float(op.from);
  const toLocal = ctx.evalVec3Float(op.to);
  const midLocal = op.mid ? ctx.evalVec3Float(op.mid) : undefined;
  assertLimbPointsInBounds(ctx, midLocal ? [fromLocal, midLocal, toLocal] : [fromLocal, toLocal]);
  const startRadius = readPositiveRadius(
    ctx,
    ctx.evalFloat(op.radius),
    'limb radius',
    MAX_LIMB_RADIUS,
  );
  const endRadius =
    op.endRadius !== undefined
      ? readPositiveRadius(ctx, ctx.evalFloat(op.endRadius), 'limb end_radius', MAX_LIMB_RADIUS)
      : startRadius;
  const fromGrid = applyFrameFloat(fromLocal, ctx.frame);
  const toGrid = applyFrameFloat(toLocal, ctx.frame);
  const midGrid = midLocal ? applyFrameFloat(midLocal, ctx.frame) : undefined;
  const res = ctx.resolvePalette(op.block, roundCell(fromGrid));
  const isBark = resolveGridState(ctx.state.catalog.blocks, res.state).descriptor.bark;
  const state =
    isBark && !res.state.axis ? { ...res.state, axis: dominantAxis(fromGrid, toGrid) } : res.state;
  const stateIdx = internGridState(
    ctx.state.catalog.blocks,
    ctx.state.states,
    ctx.state.stateToIdx,
    state,
  );
  const gridState = ctx.state.states[stateIdx]!;
  const { size, groundY } = ctx.state;
  ctx.state.treeLimbs.push({
    from: gridToStructurePoint(fromGrid, size, groundY),
    to: gridToStructurePoint(toGrid, size, groundY),
    ...(midGrid ? { mid: gridToStructurePoint(midGrid, size, groundY) } : {}),
    startRadius,
    endRadius,
    block: gridState.block,
    barkSurface: gridState.descriptor.side,
  });
};

const handleCanopyOp = (ctx: StructureOpContext, op: StructureCanopyOp): void => {
  const centerLocal = ctx.evalVec3Float(op.center);
  const radii = ctx.evalVec3Float(op.radii);
  for (const r of radii) {
    readPositiveRadius(ctx, r, 'canopy radii', MAX_CANOPY_RADIUS);
  }
  const density =
    op.density !== undefined
      ? readBoundedFloat(ctx, ctx.evalFloat(op.density), 'canopy density', 1, 100)
      : 82;
  const hollow =
    op.hollow !== undefined
      ? readBoundedFloat(ctx, ctx.evalFloat(op.hollow), 'canopy hollow', 0, 95)
      : 0;
  const droop =
    op.droop !== undefined
      ? readBoundedFloat(ctx, ctx.evalFloat(op.droop), 'canopy droop', 0, MAX_DROOP)
      : 0;
  assertCanopyCoreInBounds(ctx, centerLocal, radii);
  const centerGrid = applyFrameFloat(centerLocal, ctx.frame);
  const res = ctx.resolvePalette(op.block, roundCell(centerGrid));
  const stateIdx = internGridState(
    ctx.state.catalog.blocks,
    ctx.state.states,
    ctx.state.stateToIdx,
    res.state,
  );
  const gridState = ctx.state.states[stateIdx]!;
  const extent: Vec3Tuple =
    ctx.frame.rotate === 90 || ctx.frame.rotate === 270 ? [radii[2], radii[1], radii[0]] : radii;
  ctx.state.crownLobes.push({
    center: gridToStructurePoint(centerGrid, ctx.state.size, ctx.state.groundY),
    extent,
    species: gridState.block,
    density: density / 100,
    ...(hollow > 0 ? { hollow: hollow / 100 } : {}),
    droopM: droop,
  });
};

export const TREE_OP_HANDLERS: Readonly<Record<TreeOpKind, StructureOpHandler>> = {
  limb: defineOpHandler<'limb'>(handleLimbOp),
  canopy: defineOpHandler<'canopy'>(handleCanopyOp),
};
