import { clamp01, round2 } from '@ashfox/internal-contracts';
import type { WorldCompiledBridge, WorldCompiledRoad } from './contract';

/** Oriented deck rectangle shared by road grading, nav walkability, crossings, and the deck mesh. */
export interface BridgeDeckFootprint {
  readonly position: readonly [number, number, number];
  readonly direction: readonly [number, number];
  readonly span: number;
  readonly width: number;
}

/**
 * Deck axis authority: the unit chord from the first to the last road point within `span / 2` of
 * the bridge centre (where the road enters and leaves the crossing), or the nearest road segment
 * heading when fewer than two points fall inside.
 */
export const bridgeAxisNear = (
  points: readonly (readonly [number, number, number])[],
  x: number,
  z: number,
  span: number,
): readonly [number, number] => {
  if (points.length < 2) return [1, 0];
  const inside = points.filter((p) => Math.hypot(p[0] - x, p[2] - z) <= span * 0.5);
  let a = inside[0];
  let b = inside[inside.length - 1];
  if (!a || !b || Math.hypot(b[0] - a[0], b[2] - a[2]) < 1e-3) {
    let bestIdx = 1;
    let bestDist = Infinity;
    for (let i = 1; i < points.length; i += 1) {
      const d = Math.hypot(points[i]![0] - x, points[i]![2] - z);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    a = points[bestIdx - 1]!;
    b = points[bestIdx]!;
  }
  const len = Math.hypot(b[0] - a[0], b[2] - a[2]) || 1;
  return [(b[0] - a[0]) / len, (b[2] - a[2]) / len];
};

/** Returns true when `(wx, wz)` falls inside the oriented bridge deck footprint. */
export const isPointOnBridgeDeck = (b: BridgeDeckFootprint, wx: number, wz: number): boolean => {
  const dx = wx - b.position[0];
  const dz = wz - b.position[2];
  const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
  const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
  return along <= b.span * 0.5 && across <= b.width * 0.5;
};

/** Normalized deck parameter: 0 at the `-direction` bank, 1 at the `+direction` bank. */
export const bridgeDeckParam = (b: BridgeDeckFootprint, wx: number, wz: number): number =>
  clamp01(
    ((wx - b.position[0]) * b.direction[0] + (wz - b.position[2]) * b.direction[1]) / b.span + 0.5,
  );

/**
 * The single deck surface height authority: a parabola through bank A (`deckEnds[0]`), the
 * mid-span surface (`position[1]`), and bank B (`deckEnds[1]`). Mesh, nav nodes and road
 * polylines all read this, so the deck meets each bank without a ledge.
 */
export const bridgeDeckHeightAt = (b: WorldCompiledBridge, wx: number, wz: number): number => {
  const t = bridgeDeckParam(b, wx, wz);
  const [ya, yb] = b.deckEnds;
  return ya + (yb - ya) * t + (b.position[1] - (ya + yb) * 0.5) * 4 * t * (1 - t);
};

/** Returns the first deck covering `(wx, wz)`, if any. */
export const findBridgeDeckAt = (
  bridges: readonly WorldCompiledBridge[],
  wx: number,
  wz: number,
): WorldCompiledBridge | undefined => bridges.find((b) => isPointOnBridgeDeck(b, wx, wz));

/** Clamps every road polyline point that lies on a deck to that deck's surface profile. */
export const alignRoadsToBridgeDecks = (
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
): readonly WorldCompiledRoad[] =>
  bridges.length === 0
    ? roads
    : roads.map((road) => ({
        ...road,
        points: road.points.map((p) => {
          const deck = findBridgeDeckAt(bridges, p[0], p[2]);
          return deck ? ([p[0], round2(bridgeDeckHeightAt(deck, p[0], p[2])), p[2]] as const) : p;
        }),
      }));
