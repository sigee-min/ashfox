import { ramp } from '@ashfox/internal-contracts';
import type { SpriteRasterStats } from './stats';

export const nonTileEdgeDefinitionScore = (
  s: Pick<SpriteRasterStats, 'edgeSmoothnessRatio' | 'edgeSpikeCount'>,
): number => Math.max(s.edgeSmoothnessRatio, 1 - ramp(s.edgeSpikeCount, 0, 4));
