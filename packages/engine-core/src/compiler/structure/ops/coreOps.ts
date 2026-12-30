import type { HookAnchorPlacement } from '../../../hooks/contract';
import { STD_SCHEMAS } from '../../../hooks/stdSchemas';
import { readSocket } from '../../../project/structure/ops';
import {
  rasterizeCanopyIntoVoxels,
  rasterizeLimbIntoVoxels,
  type Vec3Tuple,
} from './treeVoxelWriter';
import {
  isEmptyWrite,
  preparePaletteEntry,
  putUnprotected,
  CARVED_AIR,
  putVoxel,
  putBox,
  resolvePaletteEntry,
  type EvalState,
  type PaletteResolution,
  type VoxelWrite,
} from './evalState';
import {
  applyFrameScalars,
  composeFrames,
  mirrorFrame,
  pointFrame,
  stepOffset,
  applyFrame,
  roomFrame,
  transformBlockState,
  type FrameTransform,
} from './transform';
import { withBlockFacing } from '../../../project/structure/state';
import { type StructureRoomMeta } from '../contract';
import { markStaticRefs } from './hygiene';
import { transformFacing } from '../../../project/structure/facings';
import { type BlockState } from '../../../project/structure/block';
import {
  type CardinalFacing,
  type ExprVec2,
  type ExprVec3,
  type IntVec2,
  type IntVec3,
  StructureInputError,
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

// --- Op context & core handlers (voxel, transform, anchor/weather, tree) ---

export interface StructureOpContext {
  readonly state: EvalState;
  readonly ownerPath: string;
  readonly frame: FrameTransform;
  readonly instance: string;
  readonly evalGroup: (
    ops: readonly StructureOp[],
    frame?: FrameTransform,
    label?: string,
    owner?: string,
  ) => void;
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
  instance = '',
): StructureOpContext => {
  const ctx: StructureOpContext = {
    state,
    ownerPath,
    frame,
    instance,
    evalGroup: (ops, sub = frame, label, owner = ownerPath) => {
      let path = instance;
      if (label) {
        const prefix = instance + label;
        const count = (state.placements.get(prefix) ?? 0) + 1;
        state.placements.set(prefix, count);
        path = prefix + '_' + count + '.';
      }
      const group = createOpContext(state, owner, sub, depth + 1, dispatchOp, visit, path);
      for (const child of ops) group.evalOp(child);
    },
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
      state.budget.check('recursion depth', depth, 24);
      state.budget.expand(1);
      state.opCount++;
      if (!visit) return dispatchOp(ctx, op);
      visit(ctx, op, () =>
        dispatchOp(
          createOpContext(state, ownerPath, frame, depth, dispatchOp, undefined, instance),
          op,
        ),
      );
    },
    visitChildren: (ops, visitor) => {
      const childCtx = createOpContext(
        state,
        ownerPath,
        frame,
        depth + 1,
        dispatchOp,
        visitor,
        instance,
      );
      for (const op of ops) childCtx.evalOp(op);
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

const slices = (a: number, b: number, split: boolean) =>
  !split || a === b
    ? [[a, b, true] as const]
    : [
        [a, a, true] as const,
        ...(b > a + 1 ? [[a + 1, b - 1, false] as const] : []),
        [b, b, true] as const,
      ];

const makeRegionWriter = (ctx: StructureOpContext, mat: (pos: IntVec3) => PaletteResolution) => {
  const cache = new Map<BlockState, BlockState>();
  return (pos: IntVec3) => {
    const res = mat(pos);
    let tx = cache.get(res.state);
    if (!tx) {
      tx = transformBlockState(res.state, ctx.frame);
      cache.set(res.state, tx);
    }
    ctx.putVoxel(pos, tx, res.assetAlias);
  };
};

function* regionBoxes(
  op: RegionOp,
  [x0, y0, z0]: IntVec3,
  [x1, y1, z1]: IntVec3,
): Generator<[IntVec3, IntVec3]> {
  const shell = op.op === 'walls' || op.op === 'frame' || op.op === 'hollow';
  for (const [y, top, end] of slices(y0, y1, shell && op.op !== 'walls')) {
    const layer = regionLayer(op.op, end);
    for (const [z, back, edge] of slices(z0, z1, layer !== 'solid')) {
      if (layer === 'corners' && !edge) continue;
      const split = layer === 'corners' || (layer === 'perimeter' && !edge);
      for (const [x, right, side] of slices(x0, x1, split)) {
        if (!side) continue;
        yield [
          [x, y, z],
          [right, top, back],
        ];
      }
    }
  }
}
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
  const mat = op.op === 'carve' ? null : preparePaletteEntry(ctx.state, op.block, ctx.ownerPath);
  if (typeof mat !== 'function') {
    const block = mat ? transformBlockState(mat.state, ctx.frame) : CARVED_AIR;
    for (const [low, high] of regionBoxes(op, [x0, y0, z0], [x1, y1, z1]))
      putBox(
        ctx.state,
        ctx.ownerPath,
        applyFrame(low, ctx.frame),
        applyFrame(high, ctx.frame),
        block,
        mat?.assetAlias ?? null,
      );
    return;
  }
  // Mixed palettes intern on first encounter in the authored frame.
  const write = makeRegionWriter(ctx, mat);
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
  op: { name: string; room?: string },
  at: IntVec3 | null,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  frame: FrameTransform,
  direction: CardinalFacing | undefined,
  ownerPath: string,
): IntVec3 => {
  const room = op.room === undefined ? undefined : rooms.get(op.room);
  if (room && at) return applyFrame(at, roomFrame(room, frame));
  if (room && direction) return roomWallCenter(room, direction);
  if (op.room === undefined && at) return applyFrame(at, frame);
  return failEval(ownerPath, 'structure.unknown-room', `Unknown room in anchor "${op.name}"`);
};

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
      chimneyTops: state.shafts.map((s) => s.top),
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
    ctx.evalGroup(op.ops, sub, 'repeat');
  }
};

const handleMirrorOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'mirror' }>,
): void => {
  ctx.evalGroup(op.ops, ctx.frame, 'mirror');
  const mirrored = composeFrames(ctx.frame, mirrorFrame(op.axis, op.center));
  ctx.evalGroup(op.ops, mirrored, 'mirror');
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
  ctx.evalGroup(target.ops, sub, op.prefab.split('.').at(-1)!, target.targetPath);
};

function socketSchema({ state, ownerPath }: StructureOpContext, ref: string) {
  const [alias, name] = ref.split('.');
  const owner = state.units.get(ownerPath);
  const imp = owner?.imports.find((i) => i.alias === alias);
  if (!imp)
    return (
      STD_SCHEMAS.find((s) => s.id === ref) ?? owner?.hooks.unit.schemas.find((s) => s.id === ref)
    );
  return state.units
    .get(state.relative(ownerPath, imp.path))
    ?.hooks.unit.schemas.find((s) => s.exported && s.name === name);
}

const handleAnchorOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'anchor' | 'target' }>,
): void => {
  const schema = op.op === 'anchor' ? socketSchema(ctx, op.schema) : undefined;
  const { state, ownerPath, frame, instance } = ctx;
  const { anchors, mcBlocks } = state.units.get(ownerPath)!.hooks.unit;
  const decl = [...anchors, ...mcBlocks]
    .filter((d) => d.span.start.offset === op.span.start.offset)
    .at(-1);
  const connector =
    schema?.capability?.kind === 'entry' ||
    (op.op === 'anchor' && ['std.road', 'std.wall_join', 'std.courtyard'].includes(op.schema));
  // A connector names a grid cell; every other anchor names a point on the sixteenth lattice.
  const at = decl?.kind === 'anchor' && !connector ? decl.at : undefined;
  if (at && !at.every((v) => Number.isInteger(v * 16)))
    throw new StructureInputError({
      code: 'structure.syntax',
      file: ownerPath,
      span: decl!.span,
      expected: 'sixteenths of a block in anchor at',
      actual: `(${at.join(', ')})`,
    });
  state.placedAnchors.push({
    span: { file: ownerPath, ...op.span },
    instance,
    frame,
    decl,
    kind: connector ? 'socket' : op.op,
  });
  if (connector && op.op === 'anchor') emitSocket(ctx, op, schema);
};

/** The point frame of each placed anchor, seen from the room or floor that holds it. */
export const resolveAnchorPlacements = (state: EvalState): readonly HookAnchorPlacement[] =>
  state.placedAnchors.map((placed) => {
    const { decl } = placed;
    const parent = decl?.kind === 'anchor' ? decl.parent : undefined;
    const room = parent?.kind === 'room' ? state.rooms.get(parent.id) : undefined;
    const floor =
      parent?.kind === 'floor' ? state.floors.find((f) => f.name === parent.id) : undefined;
    let cells = room ? roomFrame(room, placed.frame) : placed.frame;
    if (floor) cells = { ...cells, offset: [cells.offset[0], floor.y, cells.offset[2]] };
    return { ...placed, frame: pointFrame(cells) };
  });

const emitSocket = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'anchor' }>,
  schema: ReturnType<typeof socketSchema>,
) => {
  const { state, ownerPath, frame } = ctx;
  const cap = schema?.capability;
  if (state.socketIds.has(op.name))
    ctx.fail('structure.duplicate-socket', `Duplicate anchor "${op.name}"`);
  state.socketIds.add(op.name);
  const socket = readSocket(op.statement, ownerPath, cap?.kind === 'entry' ? cap.wall : 'wall');
  const direction = socket.direction ? transformFacing(socket.direction, frame) : undefined;
  const at = socket.at ? ctx.evalVec3(socket.at) : null;
  state.sockets.push({
    id: op.name,
    position: resolveSocketPosition(
      { ...socket, name: op.name },
      at,
      state.rooms,
      frame,
      direction,
      ownerPath,
    ),
    normal: direction ?? 'south',
    schema: schema?.id ?? op.schema,
    ...(cap?.kind === 'entry' ? { capability: { kind: cap.kind, target: op.name } } : {}),
    ...(socket.pool ? { pool: socket.pool } : {}),
    ...(socket.target ? { target: socket.target } : {}),
  });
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

const assertLimbPointsInBounds = (ctx: StructureOpContext, points: readonly Vec3Tuple[]): void => {
  const [w, h, d] = ctx.state.size;
  for (const local of points) {
    if (!local.every(Number.isFinite))
      ctx.fail('structure.out-of-bounds', `limb point (${local.join(', ')}) is not finite`);
    const [x, y, z] = applyFrame(local, ctx.frame);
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
        const [x, y, z] = applyFrame(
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
  const [fromGrid, toGrid] = [applyFrame(fromLocal, ctx.frame), applyFrame(toLocal, ctx.frame)];
  const midGrid = midLocal ? applyFrame(midLocal, ctx.frame) : undefined;
  const res = ctx.resolvePalette(op.block, [
    Math.round(fromGrid[0]),
    Math.round(fromGrid[1]),
    Math.round(fromGrid[2]),
  ]);
  rasterizeLimbIntoVoxels(
    ctx.state,
    fromGrid,
    toGrid,
    midGrid,
    startRadius,
    endRadius,
    res.state,
    ctx.state.opCount,
  );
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
  const centerGrid = applyFrame(centerLocal, ctx.frame);
  const res = ctx.resolvePalette(op.block, [
    Math.round(centerGrid[0]),
    Math.round(centerGrid[1]),
    Math.round(centerGrid[2]),
  ]);
  const extent: Vec3Tuple =
    ctx.frame.rotate === 90 || ctx.frame.rotate === 270 ? [radii[2], radii[1], radii[0]] : radii;
  rasterizeCanopyIntoVoxels(
    ctx.state,
    centerGrid,
    extent,
    res.state,
    density / 100,
    hollow / 100,
    droop,
  );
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
    | 'target'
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
  target: defineOpHandler<'target'>(handleAnchorOp),
  hook_decl: () => undefined,
  limb: defineOpHandler<'limb'>(handleLimbOp),
  canopy: defineOpHandler<'canopy'>(handleCanopyOp),
};
