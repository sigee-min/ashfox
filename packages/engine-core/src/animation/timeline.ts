import type { CueBoundary } from '../../../library/sdk/language/motion';
import type { AnimationClip } from '../model/motion';

const priority = { close: 0, open: 1, point: 2 };

/** Expand only after retiming. Stable sorting preserves source order even for tied closes. */
export const compileTimeline = ({ durationSeconds, cues }: AnimationClip): CueBoundary[] => {
  const boundaries: CueBoundary[] = [];
  for (const { time, endTime, ...event } of cues ?? []) {
    boundaries.push({
      ...event,
      phase: time / durationSeconds,
      edge: endTime === undefined ? 'point' : 'open',
    });
    if (endTime !== undefined)
      boundaries.push({ ...event, phase: endTime / durationSeconds, edge: 'close' });
  }
  return boundaries.sort((a, b) => a.phase - b.phase || priority[a.edge] - priority[b.edge]);
};
