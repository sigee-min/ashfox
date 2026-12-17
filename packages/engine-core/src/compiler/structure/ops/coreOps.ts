import { type Vec3Tuple } from '../tree/crownLobes';
import { isEmptyWrite, preparePaletteEntry, putUnprotected } from './evalState';
import {
  applyFrameFloat,
  applyFrameScalars,
  composeFrames,
  mirrorFrame,
  stepOffset,
} from './transform';
import { withBlockFacing } from '../../../project/structure/state';
import { type StructureRoomMeta, type StructureSocketMeta } from '../contract';
import { markStaticRefs } from './hygiene';
import { transformFacing } from '../../../project/structure/facings';
import { internGridState, resolveGridState } from '../tiles';
import { type BlockState } from '../../../project/structure/block';
import {
  MAX_STRUCTURE_OPS,
  type CardinalFacing,
  type ExprVec2,
  type ExprVec3,
  type IntVec2,
  type IntVec3,
  type StructureCanopyOp,
  type StructureLimbOp,
  type StructureOp,
  type StructureScalarExpr,
} from '../../../project/structure/contract';
import {
  describeScalar,
  evaluateExprVec2,
  evaluateExprVec3,
  evaluateScalarExpr,
  evaluateScalarInt,
} from '../../../project/structure/expr';
import { failEval } from '../spatial';
import { applyWeatheringRules } from '../weather/weathering';
import {
  CARVED_AIR,
  putVoxel,
  resolvePaletteEntry,
  type EvalState,
  type PaletteResolution,
  type VoxelWrite,
} from './evalState';
import { applyFrame, applyLinear, transformBlockState, type FrameTransform } from './transform';

// --- Op context & core handlers (voxel, transform, anchor/weather, tree) ---

export interface StructureOpContext {
  readonly state: EvalState;
  readonly ownerPath: string;
  readonly frame: FrameTransform;
  readonly evalScalar: (expr: StructureScalarExpr, targetOwner?: string) => number;
  readonly evalFloat: (expr: StructureScalarExpr, targetOwner?: string) => number;
  readonly evalVec2: (vec: ExprVec2, targetOwner?: string) => IntVec2;
  readonly evalVec3: (vec: ExprVec3, targetOwner?: string) => IntVec3;
  readonly evalVec3Float: (
    vec: ExprVec3,
    targetOwner?: string,
  ) => readonly [number, number, number];
  readonly resolvePalette: (
    keyOrState: string,
    pos?: IntVec3,
    targetOwner?: string,
  ) => PaletteResolution;
  readonly putVoxel: (
    pos: IntVec3,
    blockState: VoxelWrite,
    assetAlias: string | null,
    protectAir?: boolean,
  ) => void;
  readonly putUnprotected: (
    pos: IntVec3,
    blockState: BlockState,
    assetAlias: string | null,
  ) => void;
  readonly fail: (code: string, message: string, targetOwner?: string) => never;
  readonly evalOp: (op: StructureOp) => void;
  readonly visitChildren: (ops: readonly StructureOp[], visit: StructureOpVisitor) => void;
  readonly evalChild: (op: StructureOp, frame?: FrameTransform, targetOwner?: string) => void;
}

export type StructureOpHandler = (ctx: StructureOpContext, op: StructureOp) => void;
type StructureOpVisitor = (ctx: StructureOpContext, op: StructureOp, execute: () => void) => void;

export const defineOpHandler = <K extends StructureOp['op']>(
  fn: (ctx: StructureOpContext, op: Extract<StructureOp, { op: K }>) => void,
): StructureOpHandler => fn as StructureOpHandler;

const paramsOf = (state: EvalState, ownerPath: string) => state.units.get(ownerPath)?.params ?? {};

export const createOpContext = (
  state: EvalState,
  ownerPath: string,
  frame: FrameTransform,
  depth: number,
  dispatchOp: StructureOpHandler,
  visit?: StructureOpVisitor,
): StructureOpContext => {
  const ctx: StructureOpContext = {
    state,
    ownerPath,
    frame,
    evalScalar: (expr, o = ownerPath) => evaluateScalarInt(expr, paramsOf(state, o), o),
    evalFloat: (expr, o = ownerPath) => evaluateScalarExpr(expr, paramsOf(state, o), o),
    evalVec2: (vec, o = ownerPath) => evaluateExprVec2(vec, paramsOf(state, o), o),
    evalVec3: (vec, o = ownerPath) => evaluateExprVec3(vec, paramsOf(state, o), o),
    evalVec3Float: (vec, o = ownerPath) => [
      evaluateScalarExpr(vec[0], paramsOf(state, o), o, 'vec3'),
      evaluateScalarExpr(vec[1], paramsOf(state, o), o, 'vec3'),
      evaluateScalarExpr(vec[2], paramsOf(state, o), o, 'vec3'),
    ],
    resolvePalette: (keyOrState, pos = [0, 0, 0], o = ownerPath) =>
      resolvePaletteEntry(state, keyOrState, o, pos),
    putVoxel: (pos, blockState, assetAlias, protectAir = false) =>
      putVoxel(state, ownerPath, pos, blockState, assetAlias, protectAir),
    putUnprotected: (pos, blockState, assetAlias) =>
      putUnprotected(state, ownerPath, pos, blockState, assetAlias),
    fail: (code, message, o = ownerPath) => failEval(o, code, message),
    evalOp: (op) => {
      if (++state.opCount > MAX_STRUCTURE_OPS || depth > 24)
        ctx.fail('structure.budget', 'Structure evaluation exceeded budget');
      if (!visit) return dispatchOp(ctx, op);
      visit(ctx, op, () =>
        dispatchOp(createOpContext(state, ownerPath, frame, depth, dispatchOp), op),
      );
    },
    visitChildren: (ops, visitor) => {
      const childCtx = createOpContext(state, ownerPath, frame, depth + 1, dispatchOp, visitor);
      for (const op of ops) childCtx.evalOp(op);
    },
    evalChild: (childOp, nextFrame = frame, nextOwner = ownerPath) => {
      createOpContext(state, nextOwner, nextFrame, depth + 1, dispatchOp, visit).evalOp(childOp);
    },
  };
  return Object.freeze(ctx);
};

// Region & voxel op handlers
type RegionOp = Extract<StructureOp, { op: 'box' | 'hollow' | 'walls' | 'frame' | 'carve' }>;
const regionLayer = (kind: RegionOp['op'], end: boolean): 'solid' | 'perimeter' | 'corners' =>
  kind === 'frame'
    ? end
      ? 'perimeter'
      : 'corners'
    : kind === 'walls' || (kind === 'hollow' && !end)
      ? 'perimeter'
      : 'solid';

const makeRegionWriter = (ctx: StructureOpContext, op: RegionOp): ((pos: IntVec3) => void) => {
  if (op.op === 'carve') return (pos) => ctx.putVoxel(pos, CARVED_AIR, null);
  const mat = preparePaletteEntry(ctx.state, op.block, ctx.ownerPath);
  if (typeof mat !== 'function') {
    const tx = transformBlockState(mat.state, ctx.frame);
    return (pos) => ctx.putVoxel(pos, tx, mat.assetAlias);
  }
  const cache = new Map<BlockState, BlockState>();
  return (pos) => {
    const res = mat(pos);
    let tx = cache.get(res.state);
    if (!tx) {
      tx = transformBlockState(res.state, ctx.frame);
      cache.set(res.state, tx);
    }
    ctx.putVoxel(pos, tx, res.assetAlias);
  };
};

const handleRegionOp = (ctx: StructureOpContext, op: RegionOp): void => {
  const [fMin, fMax] = [ctx.evalVec3(op.from), ctx.evalVec3(op.to)];
  const [x0, y0, z0] = [
    Math.min(fMin[0], fMax[0]),
    Math.min(fMin[1], fMax[1]),
    Math.min(fMin[2], fMax[2]),
  ];
  const [x1, y1, z1] = [
    Math.max(fMin[0], fMax[0]),
    Math.max(fMin[1], fMax[1]),
    Math.max(fMin[2], fMax[2]),
  ];
  const write = makeRegionWriter(ctx, op);
  const [xEnds, zEnds] = [Math.max(1, x1 - x0), Math.max(1, z1 - z0)];
  for (let y = y0; y <= y1; y++) {
    const layer = regionLayer(op.op, y === y0 || y === y1);
    const dz = layer === 'corners' ? zEnds : 1;
    for (let z = z0; z <= z1; z += dz) {
      const dx = layer === 'solid' || (layer === 'perimeter' && (z === z0 || z === z1)) ? 1 : xEnds;
      for (let x = x0; x <= x1; x += dx) write(applyFrameScalars(x, y, z, ctx.frame));
    }
  }
};

const handleSetOp = (ctx: StructureOpContext, op: Extract<StructureOp, { op: 'set' }>): void => {
  ctx.state.stats.rawSetCount += 1;
  const pos = applyFrame(ctx.evalVec3(op.at), ctx.frame);
  const res = ctx.resolvePalette(op.block, pos);
  const blockState = op.facing ? withBlockFacing(res.state, op.facing) : res.state;
  ctx.putVoxel(pos, transformBlockState(blockState, ctx.frame), res.assetAlias);
};

// Transform, anchor & weathering handlers
const resolveStructurePrefab = (state: EvalState, ownerPath: string, ref: string) => {
  const dot = ref.indexOf('.');
  if (dot === -1) {
    const found = state.units.get(ownerPath)?.prefabs.find((p) => p.id === ref);
    if (!found) return failEval(ownerPath, 'structure.unknown-prefab', `Unknown prefab "${ref}"`);
    state.usedPrefabs.get(ownerPath)?.add(found.id);
    return { targetPath: ownerPath, ops: found.ops };
  }
  const [alias, name] = [ref.slice(0, dot), ref.slice(dot + 1)];
  const imp = state.units.get(ownerPath)?.imports.find((i) => i.alias === alias);
  if (!imp)
    return failEval(ownerPath, 'structure.unknown-import', `Unknown import alias "${alias}"`);
  state.usedImports.get(ownerPath)?.add(alias);
  const targetPath = state.relative(ownerPath, imp.path);
  const found = state.units.get(targetPath)?.prefabs.find((p) => p.id === name && p.exported);
  if (!found)
    return failEval(ownerPath, 'structure.unknown-prefab', `Unknown exported prefab "${ref}"`);
  state.usedPrefabs.get(targetPath)?.add(found.id);
  return { targetPath, ops: found.ops };
};

const roomWallCenter = (room: StructureRoomMeta, wall: CardinalFacing): IntVec3 => {
  const [cx, cz, y] = [
    Math.floor((room.from[0] + room.to[0]) / 2),
    Math.floor((room.from[2] + room.to[2]) / 2),
    room.from[1] + 1,
  ];
  if (wall === 'north') return [cx, y, room.from[2]];
  if (wall === 'south') return [cx, y, room.to[2]];
  return wall === 'west' ? [room.from[0], y, cz] : [room.to[0], y, cz];
};

const resolveSocketPosition = (
  op: Extract<StructureOp, { op: 'anchor' }>,
  at: IntVec3 | null,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  frame: FrameTransform,
  direction: CardinalFacing | undefined,
  ownerPath: string,
): IntVec3 => {
  const room = op.room === undefined ? undefined : rooms.get(op.room);
  if (room && at) {
    const [sx, , sz] = applyLinear([1, 0, 1], frame);
    const [dx, dy, dz] = applyLinear(at, frame);
    return [
      (sx < 0 ? room.to[0] : room.from[0]) + dx,
      room.from[1] + dy,
      (sz < 0 ? room.to[2] : room.from[2]) + dz,
    ];
  }
  if (room && direction) return roomWallCenter(room, direction);
  if (op.room === undefined && at) return applyFrame(at, frame);
  return failEval(ownerPath, 'structure.unknown-room', `Unknown room in anchor "${op.name}"`);
};

const buildSocketMeta = (
  op: Extract<StructureOp, { op: 'anchor' }>,
  at: IntVec3 | null,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  frame: FrameTransform,
  direction: CardinalFacing | undefined,
  ownerPath: string,
): StructureSocketMeta => ({
  id: op.name,
  position: resolveSocketPosition(op, at, rooms, frame, direction, ownerPath),
  normal: direction ?? 'south',
  schema: op.schema,
  ...(op.pool ? { pool: op.pool } : {}),
  ...(op.target ? { target: op.target } : {}),
});

export const handleWeatherOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'weathering' }>,
): void => {
  const { state, ownerPath } = ctx;
  state.stats.weatheringCount += 1;
  applyWeatheringRules(
    {
      seed: state.seed,
      groundY: state.groundY,
      size: state.size,
      voxels: state.voxels,
      states: state.states,
      blocks: state.catalog.blocks,
      rooms: state.rooms,
      chimneyTops: state.chimneyTops,
      openings: state.openingPlan.committed,
      protectedAir: state.protectedAir,
      customTags: state.customTags,
      ownerPath,
      resolve: (k, o, p) => resolvePaletteEntry(state, k, o, p),
      isEmptyWrite,
      put: (x, y, z, s, a) => putVoxel(state, ownerPath, [x, y, z], s, a),
      recordBreach: (x, y, z) => state.intentionalBreaches.push([x, y, z]),
    },
    op.rules,
  );
};

const handleRepeatOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'repeat' }>,
): void => {
  const count = ctx.evalScalar(op.count);
  if (!Number.isInteger(count) || count < 0 || count > 64)
    ctx.fail(
      'structure.syntax',
      `repeat count = ${describeScalar(op.count)} must be an integer in 0..64, got ${count}`,
    );
  if (count === 0) return markStaticRefs(ctx.state, ctx.ownerPath, op.ops);
  for (let i = 0; i < count; i += 1) {
    const sub = composeFrames(ctx.frame, {
      offset: stepOffset(op.axis, i * op.step),
      rotate: 0,
      mirrorX: false,
    });
    for (const child of op.ops) ctx.evalChild(child, sub);
  }
};

const handleMirrorOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'mirror' }>,
): void => {
  for (const child of op.ops) ctx.evalChild(child);
  const mirrored = composeFrames(ctx.frame, mirrorFrame(op.axis, op.center));
  for (const child of op.ops) ctx.evalChild(child, mirrored);
};

const handlePlaceOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'place' }>,
): void => {
  ctx.state.prefabUses += 1;
  const target = resolveStructurePrefab(ctx.state, ctx.ownerPath, op.prefab);
  const sub = composeFrames(ctx.frame, {
    offset: ctx.evalVec3(op.at),
    rotate: op.rotate,
    mirrorX: false,
  });
  for (const child of target.ops) ctx.evalChild(child, sub, target.targetPath);
};

const handleAnchorOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'anchor' }>,
): void => {
  if (ctx.state.socketIds.has(op.name))
    ctx.fail('structure.duplicate-socket', `Duplicate anchor "${op.name}"`);
  ctx.state.socketIds.add(op.name);
  const direction = op.facing ?? op.wall;
  ctx.state.sockets.push(
    buildSocketMeta(
      op,
      op.at ? ctx.evalVec3(op.at) : null,
      ctx.state.rooms,
      ctx.frame,
      direction ? transformFacing(direction, ctx.frame) : undefined,
      ctx.ownerPath,
    ),
  );
};

// Tree ops (limb & canopy)
const readPositiveRadius = (
  ctx: StructureOpContext,
  value: number,
  name: string,
  max: number,
): number => {
  if (!Number.isFinite(value) || value <= 0 || value > max)
    ctx.fail('structure.syntax', `${name} must be a positive number in (0, ${max}], got ${value}`);
  return value;
};

const readBoundedFloat = (
  ctx: StructureOpContext,
  value: number,
  name: string,
  min: number,
  max: number,
): number => {
  if (!Number.isFinite(value) || value < min || value > max)
    ctx.fail('structure.syntax', `${name} must be in ${min}..${max}, got ${value}`);
  return value;
};

const gridToStructurePt = ([gx, gy, gz]: Vec3Tuple, size: IntVec3, groundY: number): Vec3Tuple => [
  gx - size[0] * 0.5 + 0.5,
  gy - groundY,
  gz - size[2] * 0.5 + 0.5,
];

const assertLimbPointsInBounds = (ctx: StructureOpContext, points: readonly Vec3Tuple[]): void => {
  const [w, h, d] = ctx.state.size;
  for (const local of points) {
    if (!local.every(Number.isFinite))
      ctx.fail('structure.out-of-bounds', `limb point (${local.join(', ')}) is not finite`);
    const [x, y, z] = applyFrameFloat(local, ctx.frame);
    if (x < -0.5 || x > w - 0.5 || y < -0.5 || y > h - 0.5 || z < -0.5 || z > d - 0.5)
      ctx.fail('structure.out-of-bounds', `limb point (${x}, ${y}, ${z}) outside grid`);
  }
};

const assertCanopyCoreInBounds = (
  ctx: StructureOpContext,
  center: Vec3Tuple,
  radii: Vec3Tuple,
): void => {
  const [w, h, d] = ctx.state.size;
  for (const sx of [-1, 1])
    for (const sy of [-1, 1])
      for (const sz of [-1, 1]) {
        const [x, y, z] = applyFrameFloat(
          [center[0] + sx * radii[0], center[1] + sy * radii[1], center[2] + sz * radii[2]],
          ctx.frame,
        );
        if (x < -1 || x > w || y < -1 || y > h || z < -1 || z > d)
          ctx.fail('structure.out-of-bounds', `canopy core (${x}, ${y}, ${z}) outside grid`);
      }
};

const handleLimbOp = (ctx: StructureOpContext, op: StructureLimbOp): void => {
  const [fromLocal, toLocal] = [ctx.evalVec3Float(op.from), ctx.evalVec3Float(op.to)];
  const midLocal = op.mid ? ctx.evalVec3Float(op.mid) : undefined;
  assertLimbPointsInBounds(ctx, midLocal ? [fromLocal, midLocal, toLocal] : [fromLocal, toLocal]);
  const startRadius = readPositiveRadius(ctx, ctx.evalFloat(op.radius), 'limb radius', 12);
  const endRadius =
    op.endRadius !== undefined
      ? readPositiveRadius(ctx, ctx.evalFloat(op.endRadius), 'limb end_radius', 12)
      : startRadius;
  const [fromGrid, toGrid] = [
    applyFrameFloat(fromLocal, ctx.frame),
    applyFrameFloat(toLocal, ctx.frame),
  ];
  const midGrid = midLocal ? applyFrameFloat(midLocal, ctx.frame) : undefined;
  const res = ctx.resolvePalette(op.block, [
    Math.round(fromGrid[0]),
    Math.round(fromGrid[1]),
    Math.round(fromGrid[2]),
  ]);
  const [dx, dy, dz] = [
    Math.abs(toGrid[0] - fromGrid[0]),
    Math.abs(toGrid[1] - fromGrid[1]),
    Math.abs(toGrid[2] - fromGrid[2]),
  ];
  const axis: 'x' | 'y' | 'z' = dy >= dx && dy >= dz ? 'y' : dx >= dz ? 'x' : 'z';
  const isBark = resolveGridState(ctx.state.catalog.blocks, res.state).descriptor.bark;
  const state = isBark && !res.state.axis ? { ...res.state, axis } : res.state;
  const gridState =
    ctx.state.states[
      internGridState(ctx.state.catalog.blocks, ctx.state.states, ctx.state.stateToIdx, state)
    ]!;
  ctx.state.treeLimbs.push({
    from: gridToStructurePt(fromGrid, ctx.state.size, ctx.state.groundY),
    to: gridToStructurePt(toGrid, ctx.state.size, ctx.state.groundY),
    ...(midGrid ? { mid: gridToStructurePt(midGrid, ctx.state.size, ctx.state.groundY) } : {}),
    startRadius,
    endRadius,
    block: gridState.block,
    barkSurface: gridState.descriptor.side,
  });
};

const handleCanopyOp = (ctx: StructureOpContext, op: StructureCanopyOp): void => {
  const [centerLocal, radii] = [ctx.evalVec3Float(op.center), ctx.evalVec3Float(op.radii)];
  for (const r of radii) readPositiveRadius(ctx, r, 'canopy radii', 24);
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
      ? readBoundedFloat(ctx, ctx.evalFloat(op.droop), 'canopy droop', 0, 32)
      : 0;
  assertCanopyCoreInBounds(ctx, centerLocal, radii);
  const centerGrid = applyFrameFloat(centerLocal, ctx.frame);
  const res = ctx.resolvePalette(op.block, [
    Math.round(centerGrid[0]),
    Math.round(centerGrid[1]),
    Math.round(centerGrid[2]),
  ]);
  const gridState =
    ctx.state.states[
      internGridState(ctx.state.catalog.blocks, ctx.state.states, ctx.state.stateToIdx, res.state)
    ]!;
  const extent: Vec3Tuple =
    ctx.frame.rotate === 90 || ctx.frame.rotate === 270 ? [radii[2], radii[1], radii[0]] : radii;
  ctx.state.crownLobes.push({
    center: gridToStructurePt(centerGrid, ctx.state.size, ctx.state.groundY),
    extent,
    species: gridState.block,
    density: density / 100,
    ...(hollow > 0 ? { hollow: hollow / 100 } : {}),
    droopM: droop,
  });
};

const TRANSFORM_GROUP_HANDLERS: Readonly<
  Record<'repeat' | 'mirror' | 'place', StructureOpHandler>
> = {
  repeat: defineOpHandler<'repeat'>(handleRepeatOp),
  mirror: defineOpHandler<'mirror'>(handleMirrorOp),
  place: defineOpHandler<'place'>(handlePlaceOp),
};

export const getTransformGroupHandler = (op: StructureOp): StructureOpHandler | undefined =>
  op.op === 'repeat' || op.op === 'mirror' || op.op === 'place'
    ? TRANSFORM_GROUP_HANDLERS[op.op]
    : undefined;

export const CORE_OP_HANDLERS: Readonly<
  Record<
    | 'set'
    | 'box'
    | 'hollow'
    | 'walls'
    | 'frame'
    | 'carve'
    | 'repeat'
    | 'mirror'
    | 'place'
    | 'anchor'
    | 'hook_decl'
    | 'limb'
    | 'canopy',
    StructureOpHandler
  >
> = {
  set: defineOpHandler<'set'>(handleSetOp),
  box: defineOpHandler<'box'>(handleRegionOp),
  hollow: defineOpHandler<'hollow'>(handleRegionOp),
  walls: defineOpHandler<'walls'>(handleRegionOp),
  frame: defineOpHandler<'frame'>(handleRegionOp),
  carve: defineOpHandler<'carve'>(handleRegionOp),
  ...TRANSFORM_GROUP_HANDLERS,
  anchor: defineOpHandler<'anchor'>(handleAnchorOp),
  hook_decl: () => undefined,
  limb: defineOpHandler<'limb'>(handleLimbOp),
  canopy: defineOpHandler<'canopy'>(handleCanopyOp),
};
