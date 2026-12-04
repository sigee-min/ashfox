import { round2 } from '@ashfox/internal-contracts';
import type { WorldSourceUnit } from '../../project/world/contract';
import { bridgeAxisNear } from './bridgeDeck';
import type { WorldCompiledBridge, WorldCompiledPoi, WorldCompiledRoad } from './contract';
import { sampleGridBilinear, sampleVoxelColumnElevation } from './noise';

/** Deck rise above the chord at mid-span for each style (arches hump, timber stays flat). */
const DECK_STYLE_RISE = { arch: 0.9, timber: 0 } as const;
/** Minimum mid-span deck clearance above the channel bed. */
const DECK_BED_CLEARANCE = 1.5;

/**
 * Compiles ONLY explicitly authored `bridge` declarations (zero auto-bridges). Deck ends sit on
 * the exported voxel column tops at each bank, so the deck profile meets the road without a ledge.
 */
export const compileExplicitBridges = (
  source: WorldSourceUnit,
  heights: Float32Array,
  roads: readonly WorldCompiledRoad[],
  gridSize: number,
): readonly WorldCompiledBridge[] => {
  const { size, chunkSize } = source.terrain;
  const roadByName = new Map(roads.map((r) => [r.name, r]));
  return source.bridges.map((b) => {
    const road = roadByName.get(b.onRoad);
    const dir = bridgeAxisNear(road?.points ?? [], b.at[0], b.at[1], b.span);
    const bank = (sign: number): number =>
      sampleVoxelColumnElevation(
        heights,
        gridSize,
        size,
        chunkSize,
        b.at[0] + sign * dir[0] * b.span * 0.5,
        b.at[1] + sign * dir[1] * b.span * 0.5,
      );
    const [bankA, bankB] = [bank(-1), bank(1)];
    const bedH = sampleGridBilinear(heights, gridSize, size, b.at[0], b.at[1]);
    const midY = Math.max((bankA + bankB) * 0.5, bedH + DECK_BED_CLEARANCE);
    return {
      name: b.name,
      roadName: b.onRoad,
      position: [b.at[0], round2(midY + DECK_STYLE_RISE[b.style]), b.at[1]],
      deckEnds: [bankA, bankB],
      direction: dir,
      span: b.span,
      width: b.width ?? road?.width ?? 5,
      style: b.style,
    };
  });
};

/** Compiles ONLY explicitly authored `place` / `poi` declarations. */
export const compileExplicitPois = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
): readonly WorldCompiledPoi[] =>
  source.pois.map((p) => {
    const y = p.hasExplicitY
      ? p.at[1]
      : sampleVoxelColumnElevation(
          heights,
          gridSize,
          source.terrain.size,
          source.terrain.chunkSize,
          p.at[0],
          p.at[2],
        );
    return {
      name: p.name,
      asset: p.asset,
      position: [p.at[0], y, p.at[2]],
      facingDeg: p.facingDeg,
      scale: p.scale,
    };
  });
