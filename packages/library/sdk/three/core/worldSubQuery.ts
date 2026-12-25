import type { AshfoxSubChunkData, AshfoxSubSpanRecord } from './worldTypes';
import { ASUB_WIRE, readAsubSubData } from '../../spec/worldWire';

export type { AshfoxSubChunkData, AshfoxSubSpanRecord };

const MIN_HEADROOM_M = 1.5;

/** Decodes sparse per-chunk `.sub.bin` (`ASUB` v1) subterranean vertical spans. */
export function decodeAshfoxSubSpans(
  bytes: Uint8Array | undefined,
): AshfoxSubChunkData | undefined {
  return readAsubSubData(bytes, (cellIdx, flags, sky, floorY, ceilingY) => ({
    cellIdx,
    walkable: (flags & ASUB_WIRE.walkable) !== 0,
    portal: (flags & ASUB_WIRE.portal) !== 0,
    road: (flags & ASUB_WIRE.road) !== 0,
    skyAccess: sky / ASUB_WIRE.skyScale,
    floorY,
    ceilingY,
  }));
}

function pickBestSubSpan(
  records: readonly AshfoxSubSpanRecord[] | undefined,
  refY: number,
  requireWalkable: boolean,
): AshfoxSubSpanRecord | undefined {
  if (!records) return undefined;
  let best: AshfoxSubSpanRecord | undefined;
  let bestScore = Infinity;
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i]!;
    if (r.ceilingY - r.floorY < MIN_HEADROOM_M) continue;
    if (requireWalkable && !r.walkable) continue;
    const inside = refY >= r.floorY - 0.8 && refY <= r.ceilingY + 0.35;
    const score = (inside ? 0 : 1000) + Math.abs(r.floorY - refY);
    if (score < bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return best;
}

/** The basement floor that answers for `refY`, if one fits it better than the surface. */
export function pickAshfoxSubSpan(
  records: readonly AshfoxSubSpanRecord[] | undefined,
  surfaceY: number | undefined,
  refY: number,
  requireWalkable: boolean,
): AshfoxSubSpanRecord | undefined {
  const sub = pickBestSubSpan(records, refY, requireWalkable);
  if (!sub) return undefined;
  const insideSub = refY >= sub.floorY - 0.8 && refY <= sub.ceilingY - 0.3;
  const closerSub =
    surfaceY === undefined || Math.abs(sub.floorY - refY) <= Math.abs(surfaceY - refY);
  return insideSub || closerSub ? sub : undefined;
}
