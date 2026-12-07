import type { StructureOp } from '../../../project/structure/contract';
import { resolveStructurePrefab } from './hygiene';
import { composeRotation, runWeatherAndSocketOp, transformAnchor } from './frameOps';
import { runHangItem } from './jigsaw';
import { defineOpHandler, type StructureOpContext, type StructureOpHandler } from './opContext';
import { collectPrefabLocalBounds, computeAnchoredOffset } from './staircase';
import {
  composeFrames,
  failEval,
  mirrorFrame,
  stepOffset,
  type FrameTransform,
} from '../weather/weathering';

type TransformOpKind = 'repeat' | 'mirror' | 'place' | 'furnish' | 'anchor' | 'hook_decl';

const handleRepeatOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'repeat' }>,
): void => {
  for (let i = 0; i < op.count; i += 1) {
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
  const { state, ownerPath, frame } = ctx;
  state.prefabUses += 1;
  const target = resolveStructurePrefab(
    state.units,
    state.relative,
    ownerPath,
    op.prefab,
    state.usedImports,
    state.usedPrefabs,
    failEval,
  );
  const sub = composeFrames(frame, {
    offset: ctx.evalVec3(op.at),
    rotate: op.rotate,
    mirrorX: false,
  });
  for (const child of target.ops) ctx.evalChild(child, sub, target.targetPath);
};

const handleFurnishOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'furnish' }>,
): void => {
  const { state, ownerPath, frame } = ctx;
  const room = state.rooms.get(op.room);
  if (!room) return ctx.fail('structure.unknown-room', `Unknown room "${op.room}" in furnish`);
  for (const item of op.items) {
    if (item.kind === 'hang') {
      runHangItem(
        ownerPath,
        room,
        item.block,
        item.at,
        item.drop,
        (p, s, a) => ctx.putVoxel(p, s, a),
        (k, o, p) => ctx.resolvePalette(k, p, o),
      );
      continue;
    }
    state.prefabUses += 1;
    const target = resolveStructurePrefab(
      state.units,
      state.relative,
      ownerPath,
      item.prefab,
      state.usedImports,
      state.usedPrefabs,
      failEval,
    );
    const rot = composeRotation(item.rotate ?? 0, frame);
    const pts = collectPrefabLocalBounds(target.ops, rot, (v) =>
      ctx.evalVec3(v, target.targetPath),
    );
    const sub: FrameTransform = {
      offset: computeAnchoredOffset(
        room,
        pts,
        transformAnchor(item.on, frame),
        item.offset ?? [0, 0],
      ),
      rotate: rot,
      mirrorX: frame.mirrorX,
    };
    for (const child of target.ops) ctx.evalChild(child, sub, target.targetPath);
  }
  state.stats.furnishCount += 1;
};

const handleSocketOrHookOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'anchor' | 'hook_decl' }>,
): void => {
  runWeatherAndSocketOp(ctx.state, ctx.ownerPath, op, ctx.frame, (v) => ctx.evalVec3(v));
};

export const TRANSFORM_OP_HANDLERS: Readonly<Record<TransformOpKind, StructureOpHandler>> = {
  repeat: defineOpHandler<'repeat'>(handleRepeatOp),
  mirror: defineOpHandler<'mirror'>(handleMirrorOp),
  place: defineOpHandler<'place'>(handlePlaceOp),
  furnish: defineOpHandler<'furnish'>(handleFurnishOp),
  anchor: defineOpHandler<'anchor'>(handleSocketOrHookOp),
  hook_decl: defineOpHandler<'hook_decl'>(handleSocketOrHookOp),
};
