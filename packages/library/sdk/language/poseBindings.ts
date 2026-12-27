import type { CueBoundary } from './motion';

export interface PoseMask {
  readonly id: string;
  readonly priority: number;
  readonly weight: number;
  readonly mode: 'override' | 'additive';
  readonly joints: readonly string[];
}

export type LiveChannel = 'aim' | 'grip' | `reaction:${string}`;

/** A full-body owner must list the live operations that may still run. */
export interface PoseOwner {
  readonly priority: number;
  readonly allow: readonly LiveChannel[];
  readonly terminal?: boolean;
}

export const selectPoseOwner = <T extends PoseOwner>(owners?: readonly T[]) =>
  owners?.reduce<T | undefined>((best, next) => {
    if (!Number.isFinite(next.priority)) throw new RangeError('Invalid action priority');
    if (!best || (next.terminal && !best.terminal)) return next;
    return Boolean(next.terminal) === Boolean(best.terminal) && next.priority >= best.priority
      ? next
      : best;
  }, undefined);

/** Sample the owning clock, including after a seek. Overlapping intervals form a union. */
export const gripActive = (timeline: readonly CueBoundary[], phase: number) => {
  if (!(phase >= 0 && phase <= 1)) throw new RangeError('Invalid grip phase');
  let count = 0;
  let gated = false;
  for (const event of timeline) {
    if (event.semantic !== 'grip_window') continue;
    gated = true;
    if (event.phase <= phase) count += event.edge === 'open' ? 1 : -1;
  }
  return !gated || count > 0;
};
