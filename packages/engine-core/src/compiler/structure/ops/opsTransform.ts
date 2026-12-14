import { describeScalar } from '../../../project/structure/expr';
import type { StructureOp } from '../../../project/structure/contract';
import { markStaticRefs, resolveStructurePrefab } from './hygiene';
import { runWeatherAndSocketOp } from './frameOps';
import { defineOpHandler, type StructureOpContext, type StructureOpHandler } from './opContext';
import { composeFrames, failEval, mirrorFrame, stepOffset } from '../weather/weathering';

type TransformGroupKind = 'repeat' | 'mirror' | 'place';
type TransformOpKind = TransformGroupKind | 'anchor' | 'hook_decl';

const handleRepeatOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'repeat' }>,
): void => {
  const count = ctx.evalScalar(op.count);
  if (!Number.isInteger(count) || count < 0 || count > 64) {
    ctx.fail(
      'structure.syntax',
      `repeat count = ${describeScalar(op.count)} must be an integer in 0..64, got ${count}`,
    );
  }
  if (count === 0) {
    markStaticRefs(ctx.state, ctx.ownerPath, op.ops);
    return;
  }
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

const handleSocketOrHookOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'anchor' | 'hook_decl' }>,
): void => {
  runWeatherAndSocketOp(ctx.state, ctx.ownerPath, op, ctx.frame, (v) => ctx.evalVec3(v));
};

const TRANSFORM_GROUP_HANDLERS: Readonly<Record<TransformGroupKind, StructureOpHandler>> = {
  repeat: defineOpHandler<'repeat'>(handleRepeatOp),
  mirror: defineOpHandler<'mirror'>(handleMirrorOp),
  place: defineOpHandler<'place'>(handlePlaceOp),
};

export const getTransformGroupHandler = (op: StructureOp): StructureOpHandler | undefined =>
  op.op === 'repeat' || op.op === 'mirror' || op.op === 'place'
    ? TRANSFORM_GROUP_HANDLERS[op.op]
    : undefined;

export const TRANSFORM_OP_HANDLERS: Readonly<Record<TransformOpKind, StructureOpHandler>> = {
  ...TRANSFORM_GROUP_HANDLERS,
  anchor: defineOpHandler<'anchor'>(handleSocketOrHookOp),
  hook_decl: defineOpHandler<'hook_decl'>(handleSocketOrHookOp),
};
