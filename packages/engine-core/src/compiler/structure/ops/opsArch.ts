import type { RoomProgram, TypedDesign } from '../../../project/program/syntax/schemas';
import { AIR_STATE } from '../../../project/structure/block';
import { transformFacing } from '../../../project/structure/facings';
import type { IntVec3, StructureOp } from '../../../project/structure/contract';
import type { StructureFloorMeta, StructureRoomMeta, StructureStairMeta } from '../contract';
import { wallOrientation } from './wallFrame';
import { stageFacadeTarget, emitRoomShell } from './facade';
import {
  buildFrameRoofOp,
  emitRoomJetty,
  getRoofGuard,
  runWeatherAndSocketOp,
  transformJetty,
  transformRoomBounds,
} from './frameOps';
import { expandRoomForJetty, extendFloorEnvelope, type FloorRoomEnvelope } from './massing';
import { getTransformGroupHandler } from './opsTransform';
import { runRoofOp, runStaircaseOp } from './jigsaw';
import { defineOpHandler, type StructureOpContext, type StructureOpHandler } from './opContext';
import { applyFrame, transformBlockState, type EvalState } from '../weather/weathering';

type ArchOpKind = 'floor' | 'room' | 'staircase' | 'roof' | 'facade' | 'weathering';

type RoomOp = Extract<StructureOp, { op: 'room' }>;
type RoomBounds = Pick<StructureRoomMeta, 'from' | 'to'>;

const assertRoomBounds = (ctx: StructureOpContext, name: string, bounds: RoomBounds): void => {
  const { size } = ctx.state;
  for (const axis of [0, 1, 2] as const) {
    const min = bounds.from[axis];
    const max = bounds.to[axis];
    if (
      !Number.isSafeInteger(min) ||
      !Number.isSafeInteger(max) ||
      min < 0 ||
      min > max ||
      max >= size[axis]
    ) {
      ctx.fail('structure.out-of-bounds', `Room "${name}" outside grid (${size.join(', ')})`);
    }
  }
};

const evaluateRoomBounds = (ctx: StructureOpContext, op: RoomOp, floor: StructureFloorMeta) => {
  const [x, z] = ctx.evalVec2(op.from);
  const [w, d] = ctx.evalVec2(op.size);
  if (w < 3 || d < 3) {
    ctx.fail('structure.invalid-room', `Room "${op.name}" size >= 3x3`);
  }
  const bounds = transformRoomBounds(x, z, w, d, floor.y, floor.height, ctx.frame);
  assertRoomBounds(ctx, op.name, bounds);
  return bounds;
};

const planFloorJetty = (
  ctx: StructureOpContext,
  ops: readonly StructureOp[],
  floor: StructureFloorMeta,
) => {
  let envelope: FloorRoomEnvelope | null = null;
  const operations: (() => void)[] = [];
  // Expand placements once. Keep leaf execution ordered and let nested floors plan their own rooms.
  ctx.visitChildren(ops, (childCtx, op, execute) => {
    const expand = getTransformGroupHandler(op);
    if (expand) return expand(childCtx, op);
    if (op.op !== 'room') {
      operations.push(execute);
      return;
    }
    const bounds = evaluateRoomBounds(childCtx, op, floor);
    envelope = extendFloorEnvelope(envelope, bounds);
    operations.push(() => emitRoom(childCtx, op, bounds, floor, envelope));
  });
  return operations;
};

const handleFloorOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'floor' }>,
): void => {
  const { state, frame } = ctx;
  const y = ctx.evalScalar(op.y) + frame.offset[1];
  const height = ctx.evalScalar(op.height);
  if (height < 3 || y < 0 || y + height >= state.size[1]) {
    ctx.fail('structure.invalid-floor', `Floor "${op.name}" out of height`);
  }
  if (state.floorNames.has(op.name)) {
    ctx.fail('structure.duplicate-floor', `Duplicate floor "${op.name}"`);
  }
  state.floorNames.add(op.name);
  const jetty = transformJetty(op.jetty, frame);
  const meta: StructureFloorMeta = { name: op.name, y, height, ...(jetty ? { jetty } : {}) };
  state.floors.push(meta);
  const prev = state.currentFloor;
  state.currentFloor = meta;
  if (jetty) {
    for (const execute of planFloorJetty(ctx, op.ops, meta)) execute();
  } else {
    for (const child of op.ops) ctx.evalChild(child);
  }
  state.currentFloor = prev;
};

const handleRoomOp = (ctx: StructureOpContext, op: RoomOp): void => {
  const floor = ctx.state.currentFloor;
  if (!floor) {
    return ctx.fail('structure.room-no-floor', `Room "${op.name}" must be inside a floor`);
  }
  emitRoom(ctx, op, evaluateRoomBounds(ctx, op, floor), floor, null);
};

const emitRoom = (
  ctx: StructureOpContext,
  op: RoomOp,
  footprint: RoomBounds,
  floor: StructureFloorMeta,
  envelope: FloorRoomEnvelope | null,
): void => {
  const { state, ownerPath, frame } = ctx;
  const { bounds, edges } = expandRoomForJetty(footprint, envelope, floor.jetty);
  if (bounds !== footprint) assertRoomBounds(ctx, op.name, bounds);
  if (state.rooms.has(op.name)) ctx.fail('structure.duplicate-room', `Duplicate room "${op.name}"`);
  const prev = state.overlappingRoom(bounds);
  if (prev) ctx.fail('structure.room-overlap', `Room "${op.name}" overlaps room "${prev.name}"`);
  const meta = emitRoomShell(
    state.catalog.blocks,
    {
      name: op.name,
      kind: op.kind,
      shape: op.shape,
      from: bounds.from,
      to: bounds.to,
      plinth: op.plinth,
      floor: op.floor,
      wall: op.wall,
      frame: op.frame,
      ceiling: op.ceiling,
    },
    ownerPath,
    (p, s, a) => ctx.putVoxel(p, transformBlockState(s, frame), a),
    (p, s, a) => ctx.putUnprotected(p, transformBlockState(s, frame), a),
    (k, o, p) => ctx.resolvePalette(k, p, o),
  );
  if (Object.keys(edges).length > 0) emitRoomJetty(state, ownerPath, op, bounds, edges);
  const program = op.program ? resolveProgram(ctx, ownerPath, op.program) : undefined;
  state.registerRoom(program ? { ...meta, program } : meta);
  state.stats.roomCount += 1;
  if (op.interior || program)
    state.interiorSpecs.push({
      ownerPath,
      op: {
        ...(op.interior ?? {
          op: 'interior',
          volumes: [],
          props: [],
          groups: [],
          stories: [],
          draperies: [],
        }),
        room: op.name,
      },
      frame,
    });
};

const STAIR_METAS = new WeakMap<EvalState, StructureStairMeta[]>();

export const getStairMetas = (state: EvalState): readonly StructureStairMeta[] =>
  STAIR_METAS.get(state) ?? [];

const handleStairOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'staircase' }>,
): void => {
  const { state, ownerPath, frame } = ctx;
  const room = op.inRoom ? (state.rooms.get(op.inRoom) ?? null) : null;
  if (op.inRoom && !room) ctx.fail('structure.unknown-room', `Unknown room "${op.inRoom}"`);
  const yFrom =
    op.yFrom !== undefined
      ? ctx.evalScalar(op.yFrom) + frame.offset[1]
      : (room?.from[1] ?? state.currentFloor?.y ?? 0);
  const yTo =
    op.yTo !== undefined
      ? ctx.evalScalar(op.yTo) + frame.offset[1]
      : (room?.to[1] ??
        (state.currentFloor ? state.currentFloor.y + state.currentFloor.height : yFrom + 4));
  const [lx, lz] = ctx.evalVec2(op.at);
  const [wx, _wy, wz] = applyFrame([lx, 0, lz], frame);
  const facing = transformFacing(op.facing, frame);
  const geom = runStaircaseOp(
    ownerPath,
    state,
    { ...op, facing, mirrored: frame.mirrorX },
    [wx, wz],
    yFrom,
    yTo,
    room,
    state.openingPlan.committed,
    (x, y, z, s, a) => ctx.putVoxel([x, y, z], s, a),
    (x, y, z) => ctx.putVoxel([x, y, z], AIR_STATE, null, true),
    (k, o, p) => {
      const resolved = ctx.resolvePalette(k, p, o);

      return { ...resolved, state: transformBlockState(resolved.state, frame) };
    },
    (c, m) => ctx.fail(c, m),
  );
  const stairs = STAIR_METAS.get(state) ?? [];
  stairs.push({
    id: `stair_${stairs.length}`,
    ...(op.inRoom ? { inRoom: op.inRoom } : {}),
    style: op.style,
    yFrom,
    yTo,
    facing,
    exitFacing: geom.exitFacing,
    stepCells: geom.stepCells,
    entryCells: geom.entryCells,
    exitCells: geom.exitCells,
    ...(geom.railCells.length > 0 ? { railCells: geom.railCells } : {}),
  });
  STAIR_METAS.set(state, stairs);
  state.stats.stairCount += 1;
};

const handleRoofOp = (ctx: StructureOpContext, op: Extract<StructureOp, { op: 'roof' }>): void => {
  const { state, ownerPath, frame } = ctx;
  const worldPlaced = Boolean(op.on);
  const guard = getRoofGuard(state, ownerPath, worldPlaced, frame);
  const toW = (c: IntVec3): IntVec3 => (worldPlaced ? c : applyFrame(c, frame));
  const res = runRoofOp(
    ownerPath,
    buildFrameRoofOp(op, frame),
    op.from ? ctx.evalVec3(op.from) : null,
    op.to ? ctx.evalVec3(op.to) : null,
    state,
    (x, y, z, b, a) =>
      ctx.putVoxel(toW([x, y, z]), worldPlaced ? b : transformBlockState(b, frame), a),
    (x, y, z) => ctx.putVoxel(toW([x, y, z]), AIR_STATE, null),
    (k, o, p) => ctx.resolvePalette(k, p ?? [0, 0, 0], o),
    (c, m) => ctx.fail(c, m),
    guard.access,
  );
  guard.commit();
  state.roofCount += 1;
  if (res.hasTrim) state.hasRoofTrim = true;
  state.dormerCount += res.dormerCount;
  state.chimneyCount += res.chimneyCount;
  state.chimneyTops.push(...res.chimneyTops.map(toW));
};

const handleFacadeOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'facade' }>,
): void => {
  const { state, ownerPath, frame, fail } = ctx;
  const resolve = (key: string, owner: string, pos: IntVec3) => ctx.resolvePalette(key, pos, owner);
  state.openingPlan.apply(ctx, (delta) => {
    for (const target of op.targets) {
      const room = state.rooms.get(target.room);
      if (!room) return fail('structure.unknown-room', `Unknown room "${target.room}" in facade`);
      stageFacadeTarget(
        {
          blocks: state.catalog.blocks,
          ownerPath,
          room,
          ...wallOrientation(target.wall, frame),
          resolve,
          fail,
        },
        op.openings,
        delta,
      );
    }
  });
  state.stats.facadeCount += 1;
};

const handleWeatheringOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'weathering' }>,
): void => {
  runWeatherAndSocketOp(ctx.state, ctx.ownerPath, op, ctx.frame, (v) => ctx.evalVec3(v));
};

export const ARCH_OP_HANDLERS: Readonly<Record<ArchOpKind, StructureOpHandler>> = {
  floor: defineOpHandler<'floor'>(handleFloorOp),
  room: defineOpHandler<'room'>(handleRoomOp),
  staircase: defineOpHandler<'staircase'>(handleStairOp),
  roof: defineOpHandler<'roof'>(handleRoofOp),
  facade: defineOpHandler<'facade'>(handleFacadeOp),
  weathering: defineOpHandler<'weathering'>(handleWeatheringOp),
};

function resolveFinish(
  ctx: StructureOpContext,
  records: Readonly<Record<string, TypedDesign>>,
  finish: NonNullable<Extract<TypedDesign, { schema: 'room_program' }>['value']['finish']>,
): RoomProgram['finish'] {
  const resolved = {};
  for (const [field, value] of Object.entries(finish)) {
    if (field !== 'opening_style' && field !== 'wall_decor') {
      Object.assign(resolved, { [field]: value });
      continue;
    }
    const record = records[finish[field]!];
    if (record?.schema !== field)
      return ctx.fail('structure.unknown-finish', 'Expected ' + field + ' record ' + value);
    Object.assign(resolved, record.value);
  }
  return resolved;
}

function resolveProgram(ctx: StructureOpContext, owner: string, ref: string): RoomProgram {
  const { state } = ctx;
  const [alias, id, ...rest] = ref.split('.');
  const imp = state.units.get(owner)!.imports.find((i) => i.alias === alias);
  const records = imp && state.units.get(state.relative(owner, imp.path))?.records;
  const design = id && !rest.length ? records?.[id] : undefined;
  if (!imp || !records || design?.schema !== 'room_program')
    return ctx.fail('structure.unknown-program', 'Unknown room program ' + ref);
  state.usedImports.get(owner)?.add(imp.alias);
  const { slots, finish } = design.value;
  return {
    ...design.value,
    finish: finish && resolveFinish(ctx, records, finish),
    slots: slots.map((slot) => (slot.group ? { ...slot, group: alias + '.' + slot.group } : slot)),
  };
}
