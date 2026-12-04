import type { Vec3 } from '../model/identity';
import type { VfxEmitterShapeParams, VfxEmitterSpec } from './contract';

/** Fully resolved emitter shape arguments: the one owner of shape defaults. */
export interface ResolvedEmitterShape {
  readonly angleDeg: number;
  readonly radius: number;
  readonly innerRadius: number;
  readonly sweepDeg: number;
  readonly size: Vec3;
  readonly offset: Vec3;
}

/** Defaults for omitted shape arguments; bare `cone` and `cone()` resolve the same. */
const DEFAULT_RADIUS: Readonly<Record<VfxEmitterSpec['shape'], number>> = {
  point: 0,
  cone: 1,
  sphere: 1,
  ring: 4,
  arc: 4,
  box: 0,
};
const DEFAULT_CONE_ANGLE_DEG = 35;
const DEFAULT_ARC_SWEEP_DEG = 120;
const DEFAULT_RING_INNER_FRACTION = 0.85;
const DEFAULT_BOX_SIZE: Vec3 = [2, 2, 2];

/** Resolve an emitter's shape arguments for every lowering (simulation, Bedrock). */
export const resolveEmitterShape = (
  shape: VfxEmitterSpec['shape'],
  p: VfxEmitterShapeParams | undefined,
): ResolvedEmitterShape => {
  const radius = p?.radius ?? DEFAULT_RADIUS[shape];
  return {
    angleDeg: p?.angleDeg ?? DEFAULT_CONE_ANGLE_DEG,
    radius,
    innerRadius: p?.innerRadius ?? radius * DEFAULT_RING_INNER_FRACTION,
    sweepDeg: p?.sweepDeg ?? DEFAULT_ARC_SWEEP_DEG,
    size: p?.size ?? DEFAULT_BOX_SIZE,
    offset: p?.offset ?? [0, 0, 0],
  };
};
