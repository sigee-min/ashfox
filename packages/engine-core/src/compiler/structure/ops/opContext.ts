import type { BlockState } from '../../../project/structure/block';
import { MAX_STRUCTURE_OPS } from '../../../project/structure/contract';
import type {
  ExprVec2,
  ExprVec3,
  IntVec2,
  IntVec3,
  StructureOp,
  StructureScalarExpr,
} from '../../../project/structure/contract';
import {
  evaluateExprVec2,
  evaluateExprVec3,
  evaluateScalarExpr,
  evaluateScalarInt,
} from '../../../project/structure/expr';
import { putUnprotected, putVoxel, resolvePaletteEntry } from './jigsaw';
import {
  failEval,
  type EvalState,
  type FrameTransform,
  type PaletteResolution,
  type VoxelWrite,
} from '../weather/weathering';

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
    evalScalar: (expr, targetOwner = ownerPath) =>
      evaluateScalarInt(expr, paramsOf(state, targetOwner), targetOwner),
    evalFloat: (expr, targetOwner = ownerPath) =>
      evaluateScalarExpr(expr, paramsOf(state, targetOwner), targetOwner),
    evalVec2: (vec, targetOwner = ownerPath) =>
      evaluateExprVec2(vec, paramsOf(state, targetOwner), targetOwner),
    evalVec3: (vec, targetOwner = ownerPath) =>
      evaluateExprVec3(vec, paramsOf(state, targetOwner), targetOwner),
    evalVec3Float: (vec, targetOwner = ownerPath) => [
      evaluateScalarExpr(vec[0], paramsOf(state, targetOwner), targetOwner, 'vec3'),
      evaluateScalarExpr(vec[1], paramsOf(state, targetOwner), targetOwner, 'vec3'),
      evaluateScalarExpr(vec[2], paramsOf(state, targetOwner), targetOwner, 'vec3'),
    ],
    resolvePalette: (keyOrState, pos = [0, 0, 0], targetOwner = ownerPath) =>
      resolvePaletteEntry(state, keyOrState, targetOwner, pos),
    putVoxel: (pos, blockState, assetAlias, protectAir = false) =>
      putVoxel(state, ownerPath, pos, blockState, assetAlias, protectAir),
    putUnprotected: (pos, blockState, assetAlias) =>
      putUnprotected(state, ownerPath, pos, blockState, assetAlias),
    fail: (code, message, targetOwner = ownerPath) => failEval(targetOwner, code, message),
    evalOp: (op) => {
      if (++state.opCount > MAX_STRUCTURE_OPS || depth > 24) {
        ctx.fail('structure.budget', 'Structure evaluation exceeded budget');
      }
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
