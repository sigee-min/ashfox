import { round2 } from '@ashfox/internal-contracts';
import { WORLD_HEIGHT_LIMIT } from '../../project/world/limits';
import type { WorldSourceUnit } from '../../project/world/contract';
import type { WorldCompiledLandmark, WorldSightlineCheck } from './contract';
import { sampleGridBilinear } from './noise';

const raycastLandmarkLos = (
  heights: Float32Array,
  gridSize: number,
  size: number,
  { pos: fromRaw, hasY }: WorldSourceUnit['landmarks'][number]['visibilityFrom'][number],
  target: readonly [number, number, number],
  groundY: number,
  elevation: number,
): WorldSightlineCheck => {
  const fromY = hasY
    ? fromRaw[1]
    : round2(sampleGridBilinear(heights, gridSize, size, fromRaw[0], fromRaw[2]) + 1.7);
  const from: readonly [number, number, number] = [fromRaw[0], fromY, fromRaw[2]];
  const dist = Math.hypot(target[0] - from[0], target[2] - from[2]);
  const cellStep = Math.max(1, (size / Math.max(2, gridSize - 1)) * 0.5);
  const steps = Math.max(2, Math.floor(dist / cellStep));
  const trace = (peakY: number) => {
    let blocker: readonly [number, number, number] | undefined;
    let maxBlock = 0;
    for (let i = 1; i < steps; i += 1) {
      const t = i / steps;
      const x = from[0] + (target[0] - from[0]) * t;
      const z = from[2] + (target[2] - from[2]) * t;
      const rayY = from[1] + (peakY - from[1]) * t;
      const h = sampleGridBilinear(heights, gridSize, size, x, z);
      const excess = h - (rayY - 0.15);
      if (excess > 0) {
        if (!blocker) blocker = [round2(x), round2(h), round2(z)];
        const requiredAtPeak = excess / t;
        maxBlock = Math.max(maxBlock, requiredAtPeak);
      }
    }
    return { blocker, maxBlock };
  };
  const { blocker, maxBlock } = trace(target[1]);
  if (!blocker) return { from, visible: true };
  // Only interior samples are tested (0 < t < 1). Verify the rounded authored
  // peak, including a repair that just fits below the source height ceiling.
  const delta = Math.min(round2(maxBlock + 1), WORLD_HEIGHT_LIMIT - elevation);
  const repaired = round2(groundY + (elevation + delta));
  const clears = delta > 0 && Number.isFinite(repaired) && !trace(repaired).blocker;
  return { from, visible: false, blocker, requiredElevationDelta: clears ? delta : null };
};

/** Compiles declared landmarks and verifies 3D terrain line-of-sight from `visibility_from` points. */
export const compileLandmarks = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
): readonly WorldCompiledLandmark[] =>
  source.landmarks.map((lm) => {
    const groundY = lm.hasExplicitY
      ? lm.at[1]
      : sampleGridBilinear(heights, gridSize, size, lm.at[0], lm.at[2]);
    const peakY = round2(groundY + lm.elevation);
    const target: readonly [number, number, number] = [lm.at[0], peakY, lm.at[2]];
    return {
      name: lm.name,
      kind: lm.kind,
      position: [lm.at[0], round2(groundY), lm.at[2]],
      peakY,
      sightlines: lm.visibilityFrom.map((v) =>
        raycastLandmarkLos(heights, gridSize, size, v, target, groundY, lm.elevation),
      ),
    };
  });
