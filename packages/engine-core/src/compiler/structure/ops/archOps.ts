import { readCell, type BrickField } from '../bricks';
import {
  reflectState,
  turnState,
  AIR_STATE,
  type BlockState,
} from '../../../project/structure/block';
import {
  emitRoomJetty,
  expandRoomForJetty,
  extendFloorEnvelope,
  type FloorRoomEnvelope,
  type RoomBounds,
  wallOrientation,
  emitRoomShell,
} from './massing';
import { evaluationBlockAt } from '../meta/physics';
import { stageFacadeTarget } from './facade';
import type { RoomProgram, TypedDesign } from '../../../project/program/syntax/schemas';
import {
  type BlockRotation,
  type IntVec3,
  type StructureOp,
} from '../../../project/structure/contract';
import { transformFacing } from '../../../project/structure/facings';
import type { StructureFloorMeta, StructureRoomMeta, StructureStairMeta } from '../contract';
import { emitRoof, type RoofVoxelAccess } from '../roof/roofGable';
import {
  defineOpHandler,
  getTransformGroupHandler,
  handleWeatherOp,
  type StructureOpContext,
  type StructureOpHandler,
} from './coreOps';
import { putVoxel, type EvalState } from './evalState';
import { emitStaircase } from './staircase';
import {
  applyFrame,
  transformAnchor,
  transformBlockState,
  transformJetty,
  transformRoomBounds,
  transformXZ,
  type FrameTransform,
} from './transform';

// --- Roof guard & architectural op handlers ---

const roofHeightMap = new WeakMap<EvalState, Map<number, number>>();

const canPlaceRoofCell = (
  roofMaxY: Map<number, number>,
  voxels: BrickField,
  [w, h, d]: IntVec3,
  isRoomInterior: EvalState['isRoomInterior'],
  [x, y, z]: IntVec3,
  kind: 'roof' | 'gable' | 'soffit',
): boolean => {
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return true;
  const prev = roofMaxY.get(z * w + x) ?? -1;
  if (kind === 'soffit')
    return prev < y && readCell(voxels, (y * d + z) * w + x) <= 0 && !isRoomInterior(x, y, z);
  if (kind === 'gable') return prev < y && !isRoomInterior(x, y, z);
  return prev < y || (prev === y && readCell(voxels, (y * d + z) * w + x) <= 0);
};

const readRoofVoxelAt = (
  state: EvalState,
  worldPlaced: boolean,
  frame: FrameTransform,
  [wx, wy, wz]: IntVec3,
): BlockState | null => {
  const [w, h, d] = state.size;
  if (wx < 0 || wx >= w || wy < 0 || wy >= h || wz < 0 || wz >= d) return null;
  const v = readCell(state.voxels, (wy * d + wz) * w + wx);
  if (v <= 0) return null;
  const raw = state.states[v]!;
  if (worldPlaced) return raw;
  const unrot = turnState(raw, ((360 - frame.rotate) % 360) as BlockRotation);
  return frame.mirrorX ? reflectState(unrot, 'x') : unrot;
};

const stageRoofGuard = (
  state: EvalState,
  toW: (c: IntVec3) => IntVec3,
  roofMaxY: Map<number, number>,
) => {
  const pending = new Map<number, number>();
  const canPlace: RoofVoxelAccess['canPlace'] = (x, y, z, kind) => {
    const world = toW([x, y, z]);
    if (!canPlaceRoofCell(roofMaxY, state.voxels, state.size, state.isRoomInterior, world, kind))
      return false;
    if (kind === 'roof') {
      const col = world[2] * state.size[0] + world[0];
      if (world[1] > (pending.get(col) ?? roofMaxY.get(col) ?? -1)) pending.set(col, world[1]);
    }
    return true;
  };
  return {
    canPlace,
    commit: () => {
      for (const [col, y] of pending) roofMaxY.set(col, y);
      pending.clear();
    },
  };
};

const getRoofGuard = (
  state: EvalState,
  ownerPath: string,
  worldPlaced: boolean,
  frame: FrameTransform,
) => {
  let roofMaxY = roofHeightMap.get(state);
  if (!roofMaxY) {
    roofMaxY = new Map<number, number>();
    roofHeightMap.set(state, roofMaxY);
  }
  const toW = (c: IntVec3): IntVec3 => (worldPlaced ? c : applyFrame(c, frame));
  const [w, h, d] = state.size;
  const { canPlace, commit } = stageRoofGuard(state, toW, roofMaxY);
  const access: RoofVoxelAccess = {
    blocks: state.catalog.blocks,
    canPlace,
    readVoxel: (x, y, z) => readRoofVoxelAt(state, worldPlaced, frame, toW([x, y, z])),
    inBounds: (x, y, z) => {
      const [wx, wy, wz] = toW([x, y, z]);
      return wx >= 0 && wx < w && wy >= 0 && wy < h && wz >= 0 && wz < d;
    },
    prevRoofMaxY: (x, z) => {
      const [wx, , wz] = toW([x, 0, z]);
      if (wx < 0 || wx >= w || wz < 0 || wz >= d) return -Infinity;
      const maxY = roofMaxY!.get(wz * w + wx) ?? -1;
      return maxY < 0 ? -Infinity : worldPlaced ? maxY : maxY - frame.offset[1];
    },
    isInsideRoom: (x, y, z) => state.isRoomInterior(...toW([x, y, z])),
    forcePut: (x, y, z, b, a) =>
      putVoxel(
        state,
        ownerPath,
        toW([x, y, z]),
        worldPlaced ? b : transformBlockState(b, frame),
        a,
      ),
  };
  return { access, commit };
};

const assertRoomBounds = (ctx: StructureOpContext, name: string, bounds: RoomBounds): void => {
  const { size } = ctx.state;
  for (const axis of [0, 1, 2] as const) {
    const [min, max] = [bounds.from[axis], bounds.to[axis]];
    if (
      !Number.isSafeInteger(min) ||
      !Number.isSafeInteger(max) ||
      min < 0 ||
      min > max ||
      max >= size[axis]
    )
      ctx.fail('structure.out-of-bounds', `Room "${name}" outside grid (${size.join(', ')})`);
  }
};

const evaluateRoomBounds = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'room' }>,
  floor: StructureFloorMeta,
) => {
  const [[x, z], [w, d]] = [ctx.evalVec2(op.from), ctx.evalVec2(op.size)];
  if (w < 3 || d < 3) ctx.fail('structure.invalid-room', `Room "${op.name}" size >= 3x3`);
  const bounds = transformRoomBounds(x, z, w, d, floor.y, floor.height, ctx.frame);
  assertRoomBounds(ctx, op.name, bounds);
  return bounds;
};

const resolveFinish = (
  ctx: StructureOpContext,
  file: string,
  records: Readonly<Record<string, TypedDesign>>,
  finish: NonNullable<Extract<TypedDesign, { schema: 'room_program' }>['value']['finish']>,
): RoomProgram['finish'] => {
  const resolved: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(finish)) {
    if (field === 'wall' || field === 'floor') {
      const registry = ctx.state.catalog.records;
      const entry = registry.get(['surface_finish', 'relief_pattern', 'material_family'], {
        file,
        id: finish[field]!,
      });
      resolved[field] = {
        field: {
          surface_finish: 'finish',
          material_family: 'material',
          relief_pattern: 'relief_pattern',
        }[entry.schema],
        id: registry.binding(entry),
      };
      continue;
    }
    if (field !== 'opening_style' && field !== 'wall_decor') {
      resolved[field] = value;
      continue;
    }
    const rec = records[finish[field]!];
    if (rec?.schema !== field)
      return ctx.fail('structure.unknown-finish', 'Expected ' + field + ' record ' + value);
    Object.assign(resolved, rec.value);
  }
  return resolved as RoomProgram['finish'];
};

const resolveProgram = (ctx: StructureOpContext, owner: string, ref: string): RoomProgram => {
  const [alias, id, ...rest] = ref.split('.');
  const imp = ctx.state.units.get(owner)!.imports.find((i) => i.alias === alias);
  const records = imp && ctx.state.units.get(ctx.state.relative(owner, imp.path))?.records;
  const design = id && !rest.length ? records?.[id] : undefined;
  if (!imp || !records || design?.schema !== 'room_program')
    return ctx.fail('structure.unknown-program', 'Unknown room program ' + ref);
  ctx.state.usedImports.get(owner)?.add(imp.alias);
  const { slots, finish } = design.value;
  return {
    ...design.value,
    finish: finish && resolveFinish(ctx, ctx.state.relative(owner, imp.path), records, finish),
    slots: slots.map((slot) => (slot.group ? { ...slot, group: alias + '.' + slot.group } : slot)),
  };
};

const emitRoom = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'room' }>,
  footprint: RoomBounds,
  floor: StructureFloorMeta,
  envelope: FloorRoomEnvelope | null,
): void => {
  const { state, ownerPath, frame } = ctx;
  const { bounds, edges } = expandRoomForJetty(footprint, envelope, floor.jetty);
  if (bounds !== footprint) assertRoomBounds(ctx, op.name, bounds);
  if (state.rooms.has(op.name)) ctx.fail('structure.duplicate-room', `Duplicate room "${op.name}"`);
  state.budget.visit(bounds.to.reduce<number>((n, v, i) => n * (v - bounds.from[i]! + 1), 1));
  const prev = state.overlappingRoom(bounds);
  if (prev) ctx.fail('structure.room-overlap', `Room "${op.name}" overlaps room "${prev.name}"`);
  const meta = emitRoomShell(ctx, op, bounds);
  if (Object.keys(edges).length > 0) emitRoomJetty(state, ownerPath, op, bounds, edges);
  const program = op.program ? resolveProgram(ctx, ownerPath, op.program) : undefined;
  state.registerRoom(program ? { ...meta, program } : meta);
  state.stats.roomCount += 1;
  if (op.anchors) ctx.evalGroup(op.anchors);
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

const planFloorJetty = (
  ctx: StructureOpContext,
  ops: readonly StructureOp[],
  meta: StructureFloorMeta,
) => {
  let envelope: FloorRoomEnvelope | null = null;
  const operations: (() => void)[] = [];
  ctx.visitChildren(ops, (childCtx, child, execute) => {
    const expand = getTransformGroupHandler(child);
    if (expand) return expand(childCtx, child);
    if (child.op !== 'room') return void operations.push(execute);
    const bounds = evaluateRoomBounds(childCtx, child, meta);
    envelope = extendFloorEnvelope(envelope, bounds);
    operations.push(() => emitRoom(childCtx, child, bounds, meta, envelope));
  });
  return operations;
};

const handleFloorOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'floor' }>,
): void => {
  const { state, frame } = ctx;
  const [y, height] = [ctx.evalScalar(op.y) + frame.offset[1], ctx.evalScalar(op.height)];
  if (height < 3 || y < 0 || y + height >= state.size[1])
    ctx.fail('structure.invalid-floor', `Floor "${op.name}" out of height`);
  if (state.floorNames.has(op.name))
    ctx.fail('structure.duplicate-floor', `Duplicate floor "${op.name}"`);
  state.floorNames.add(op.name);
  const jetty = transformJetty(op.jetty, frame);
  const meta: StructureFloorMeta = { name: op.name, y, height, ...(jetty ? { jetty } : {}) };
  state.floors.push(meta);
  const prev = state.currentFloor;
  state.currentFloor = meta;
  if (jetty) for (const execute of planFloorJetty(ctx, op.ops, meta)) execute();
  else ctx.evalGroup(op.ops);
  state.currentFloor = prev;
};

const STAIR_METAS = new WeakMap<EvalState, StructureStairMeta[]>();
export const getStairMetas = (state: EvalState): readonly StructureStairMeta[] =>
  STAIR_METAS.get(state) ?? [];

const resolveStairSpanY = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'staircase' }>,
  room: StructureRoomMeta | null,
): readonly [number, number] => {
  const { state, frame } = ctx;
  const yFrom =
    op.yFrom !== undefined
      ? ctx.evalScalar(op.yFrom) + frame.offset[1]
      : (room?.from[1] ?? state.currentFloor?.y ?? 0);
  const yTo =
    op.yTo !== undefined
      ? ctx.evalScalar(op.yTo) + frame.offset[1]
      : (room?.to[1] ??
        (state.currentFloor ? state.currentFloor.y + state.currentFloor.height : yFrom + 4));
  return [yFrom, yTo];
};

const handleStairOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'staircase' }>,
): void => {
  const { state, ownerPath, frame } = ctx;
  const room = op.inRoom ? (state.rooms.get(op.inRoom) ?? null) : null;
  if (op.inRoom && !room) ctx.fail('structure.unknown-room', `Unknown room "${op.inRoom}"`);
  const [yFrom, yTo] = resolveStairSpanY(ctx, op, room);
  const [lx, lz] = ctx.evalVec2(op.at);
  const [wx, , wz] = applyFrame([lx, 0, lz], frame);
  const facing = transformFacing(op.facing, frame);
  const stringers: IntVec3[] = [];
  const slabCuts: IntVec3[] = [];
  const geom = emitStaircase(
    {
      ownerPath,
      size: state.size,
      reserve: (work) => {
        state.opCount += work;
        state.budget.visit(work);
      },
      room,
      openings: state.openingPlan.committed,
      blockAt: (x, y, z) => evaluationBlockAt(state, x, y, z),
      stringers,
      put: (x, y, z, s, a) => ctx.putVoxel([x, y, z], s, a),
      carve: (x, y, z) => {
        if (y === yTo) slabCuts.push([x, y, z]);
        ctx.putVoxel([x, y, z], AIR_STATE, null, true);
      },
      resolve: (k, o, p) => {
        const res = ctx.resolvePalette(k, p, o);
        return { ...res, state: transformBlockState(res.state, frame) };
      },
      fail: (c, m) => ctx.fail(c, m),
    },
    {
      style: op.style,
      mirrored: frame.mirrorX,
      at: [wx, wz],
      yFrom,
      yTo,
      facing,
      width: op.width ?? 1,
      stair: op.stair,
      landing: op.landing,
      rail: op.rail,
      headroom: op.headroom ?? 3,
    },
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
    stringers,
    slabCuts,
    stepCells: geom.stepCells,
    entryCells: geom.entryCells,
    exitCells: geom.exitCells,
    ...(geom.railCells.length > 0 ? { railCells: geom.railCells } : {}),
  });
  STAIR_METAS.set(state, stairs);
  state.stats.stairCount += 1;
};

const frameRoofOp = (
  op: Extract<StructureOp, { op: 'roof' }>,
  frame: FrameTransform,
): Extract<StructureOp, { op: 'roof' }> =>
  !op.on
    ? op
    : {
        ...op,
        axis: frame.rotate === 90 || frame.rotate === 270 ? (op.axis === 'x' ? 'z' : 'x') : op.axis,
        ...(op.dormers
          ? { dormers: op.dormers.map((d) => ({ ...d, wall: transformFacing(d.wall, frame) })) }
          : {}),
        ...(op.chimneys
          ? {
              chimneys: op.chimneys.map((c) => ({
                ...c,
                corner: transformAnchor(c.corner, frame) as typeof c.corner,
                offset: transformXZ(c.offset, frame),
              })),
            }
          : {}),
      };

const handleRoofOp = (ctx: StructureOpContext, op: Extract<StructureOp, { op: 'roof' }>): void => {
  const { state, ownerPath, frame } = ctx;
  const worldPlaced = Boolean(op.on);
  const guard = getRoofGuard(state, ownerPath, worldPlaced, frame);
  const toW = (c: IntVec3): IntVec3 => (worldPlaced ? c : applyFrame(c, frame));
  const framedOp = frameRoofOp(op, frame);
  const target = framedOp.on
    ? state.roofBounds(framedOp.on)
    : { from: ctx.evalVec3(op.from!), to: ctx.evalVec3(op.to!) };
  if (!target) return ctx.fail('structure.unknown-room', `Unknown roof room "${framedOp.on}"`);
  const res = emitRoof(
    {
      blocks: state.catalog.blocks,
      style: framedOp.style,
      axis: framedOp.axis,
      from: target.from,
      to: target.to,
      overhang: framedOp.overhang ?? 0,
      pitch: framedOp.pitch ?? 'standard',
      stair: framedOp.stair,
      trim: framedOp.trim,
      ridge: framedOp.ridge,
      gable: framedOp.gable,
      underEave: framedOp.underEave,
      battlement: framedOp.battlement,
      access: guard.access,
      dormers: framedOp.dormers,
      chimneys: framedOp.chimneys,
    },
    state.rooms,
    (x, y, z, b, a) =>
      ctx.putVoxel(toW([x, y, z]), worldPlaced ? b : transformBlockState(b, frame), a),
    (x, y, z) => ctx.putVoxel(toW([x, y, z]), AIR_STATE, null),
    (k, o, p) => {
      const r = ctx.resolvePalette(k, p ?? [0, 0, 0], o);
      return { ...r, definition: state.catalog.blocks.get(r.state.block)?.value };
    },
    ownerPath,
  );
  guard.commit();
  state.roofCount += 1;
  if (res.hasTrim) state.hasRoofTrim = true;
  state.dormerCount += res.dormerCount;
  for (const { base, top, capped } of res.shafts)
    state.shafts.push({ base: toW(base), top: toW(top), capped });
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

export const ARCH_OP_HANDLERS: Readonly<
  Record<'floor' | 'room' | 'staircase' | 'roof' | 'facade' | 'weathering', StructureOpHandler>
> = {
  floor: defineOpHandler<'floor'>(handleFloorOp),
  room: defineOpHandler<'room'>((ctx, op) => {
    const floor = ctx.state.currentFloor;
    if (!floor)
      return ctx.fail('structure.room-no-floor', `Room "${op.name}" must be inside a floor`);
    emitRoom(ctx, op, evaluateRoomBounds(ctx, op, floor), floor, null);
  }),
  staircase: defineOpHandler<'staircase'>(handleStairOp),
  roof: defineOpHandler<'roof'>(handleRoofOp),
  facade: defineOpHandler<'facade'>(handleFacadeOp),
  weathering: defineOpHandler<'weathering'>(handleWeatherOp),
};
