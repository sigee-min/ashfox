import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import { type ParsedBlockState } from '../../../project/structure/state';
import { ironBarsBoxes, shapeBoxSpecs } from '../mesh/shapes';
import { type BlockDescriptor } from '../tiles/blocks';

/** Cell-local box in 1/16 block units; collider y may exceed 16 (fence and wall posts). */
export interface LocalBox16 {
  readonly from: Vec3;
  readonly to: Vec3;
}

export interface PhysicsState {
  readonly parsed: ParsedBlockState;
  readonly facing: CardinalFacing;
}

/** Fence and wall colliders stand 1.5 blocks tall so a body cannot step or jump over them. */
const BARRIER_HEIGHT_16 = 24;
const FULL_BOX: readonly LocalBox16[] = [{ from: [0, 0, 0], to: [16, 16, 16] }];
/** Furniture-like shapes collide as one bounding box of their visible parts. */
const BOUNDED_SHAPES = new Set<BlockDescriptor['shape']>(['boxes', 'post']);

const boundsOf = (boxes: readonly LocalBox16[]): readonly LocalBox16[] => {
  if (boxes.length <= 1) return boxes;
  const from: [number, number, number] = [16, 16, 16];
  const to: [number, number, number] = [0, 0, 0];
  for (const b of boxes) {
    for (let a = 0; a < 3; a += 1) {
      from[a] = Math.min(from[a]!, b.from[a]!);
      to[a] = Math.max(to[a]!, b.to[a]!);
    }
  }
  return [{ from, to }];
};

const raiseBarrier = (boxes: readonly LocalBox16[]): readonly LocalBox16[] => {
  const seen = new Set<string>();
  const out: LocalBox16[] = [];
  for (const b of boxes) {
    const box: LocalBox16 = {
      from: [b.from[0], 0, b.from[2]],
      to: [b.to[0], BARRIER_HEIGHT_16, b.to[2]],
    };
    const key = `${box.from.join(',')}:${box.to.join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(box);
  }
  return out;
};

const strip = (boxes: readonly LocalBox16[]): readonly LocalBox16[] =>
  boxes.map((b) => ({ from: b.from, to: b.to }));

/** Visible solid boxes of one block; passable blocks have none. */
export const blockSolidBoxes = (
  desc: BlockDescriptor,
  state: PhysicsState,
): readonly LocalBox16[] => {
  if (desc.passable || desc.shape === 'air') return [];
  if (desc.shape === 'full') return FULL_BOX;
  if (desc.shape === 'pane') return strip(ironBarsBoxes(state.parsed.properties));
  return strip(shapeBoxSpecs(desc, state.parsed, state.facing));
};

/** Collision boxes of one block, from its shape and state; passable blocks have none. */
export const blockCollisionBoxes = (
  desc: BlockDescriptor,
  state: PhysicsState,
): readonly LocalBox16[] => {
  const solids = blockSolidBoxes(desc, state);
  if (desc.shape === 'fence' || desc.shape === 'wall') return raiseBarrier(solids);
  return BOUNDED_SHAPES.has(desc.shape) ? boundsOf(solids) : solids;
};
