import { ramp } from '@ashfox/internal-contracts';
import type { SpriteAuthoringTelemetry } from '../../compiler/sprite/contract';
import type { SpriteRasterStats } from './stats';

export const nonTileEdgeDefinitionScore = (
  telemetry: Pick<SpriteAuthoringTelemetry, 'outlinePixels' | 'hasRimHighlight'>,
  s: Pick<SpriteRasterStats, 'edgeSmoothnessRatio' | 'edgeSpikeCount'>,
): number => {
  const outline = telemetry.outlinePixels > 0 ? 0.6 : 0.25;
  const rim = telemetry.hasRimHighlight ? 0.2 : 0;
  const smooth = 0.2 * Math.max(s.edgeSmoothnessRatio, 1 - ramp(s.edgeSpikeCount, 0, 4));
  return Math.min(1, outline + rim + smooth);
};
