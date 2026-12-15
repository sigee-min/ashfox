import type { WorldCompiledCave, WorldRiver, WorldWaterfall } from './contract';
import { detectCenoteWaterfalls } from './subExtras';

/** Detects pure geometric waterfalls plus coupled cenote skylight waterfall plunges. */
export const detectWaterfalls = (
  rivers: readonly WorldRiver[],
  caves: readonly WorldCompiledCave[] = [],
  waterLevel?: Float32Array,
  gridSize = 0,
  size = 0,
): readonly WorldWaterfall[] => {
  const out: WorldWaterfall[] = [];
  for (const r of rivers) {
    let lastIdx = -6;
    for (let i = 0; i + 2 < r.points.length; i += 1) {
      if (i - lastIdx < 5) continue;
      const top = r.points[i]!;
      const bot = r.points[Math.min(r.points.length - 1, i + 3)]!;
      const drop = top[1] - bot[1];
      const horiz = Math.hypot(bot[0] - top[0], bot[2] - top[2]);
      if (drop >= 4 && horiz <= Math.max(8, drop * 1.6)) {
        lastIdx = i;
        const len = Math.max(1e-4, horiz);
        out.push({
          id: `${r.id}_fall_${out.length + 1}`,
          riverId: r.id,
          top,
          bottom: bot,
          width: r.width,
          drop,
          direction: [(bot[0] - top[0]) / len, (bot[2] - top[2]) / len],
        });
      }
    }
  }
  if (waterLevel && gridSize > 0 && size > 0 && caves.length > 0) {
    out.push(...detectCenoteWaterfalls(caves, rivers, waterLevel, gridSize, size));
  }
  return out;
};
