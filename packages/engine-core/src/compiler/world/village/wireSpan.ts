import { type Xz } from './contract';
import { tryMountProp, type DressingCtx } from './propSite';

const MIN_WIRE_SPAN_M = 2;
const MAX_WIRE_SPAN_M = 24;
const MAX_WIRE_STEP_Y_M = 1;

export interface AcceptedPole {
  readonly at: Xz;
  readonly y: number;
}

const wireElevation = (start: number, end: number) => {
  const dy = end - start;
  if (Math.abs(dy) > MAX_WIRE_STEP_Y_M) return null;
  return {
    levelY: (start + end) * 0.5,
    ...(Math.abs(dy) > 1e-4 ? { riseY: dy } : {}),
  };
};

/** Spans an overhead `utility_wire` between two actual accepted neighboring utility poles. */
export const mountUtilityWireSpan = (
  ctx: DressingCtx,
  a: AcceptedPole,
  b: AcceptedPole,
  id: string,
): boolean => {
  const elevation = wireElevation(a.y, b.y);
  if (!elevation) return false;
  const [dx, dz] = [b.at[0] - a.at[0], b.at[1] - a.at[1]];
  const span = Math.hypot(dx, dz);
  if (span < MIN_WIRE_SPAN_M || span > MAX_WIRE_SPAN_M) return false;
  const baseSpan = ctx.clearance.fixtures.utility_wire.half[0] * 2;
  const mounted = tryMountProp(
    ctx,
    {
      id,
      asset: 'utility_wire',
      ...elevation,
      stretchX: span / baseSpan,
      overheadSpan: true,
    },
    {
      at: [(a.at[0] + b.at[0]) * 0.5, (a.at[1] + b.at[1]) * 0.5],
      facingDeg: (Math.atan2(-dz, dx) * 180) / Math.PI,
    },
  );

  return mounted;
};
