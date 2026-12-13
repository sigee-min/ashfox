import { WorldSpatialBins } from './spatialBins';
import { clamp01, round2 } from '@ashfox/internal-contracts';
import type { WorldCompiledBridge, WorldCompiledRoad } from './contract';

/** Snaps any 2D vector onto the nearest cardinal unit direction (`+X | -X | +Z | -Z`). */
export const snapBridgeDirection = (
  dx: number,
  dz: number,
): { readonly dir: readonly [number, number]; readonly deg: 0 | 90 | 180 | 270 } => {
  if (Math.abs(dx) >= Math.abs(dz)) {
    return dx >= 0 ? { dir: [1, 0], deg: 90 } : { dir: [-1, 0], deg: 270 };
  }
  return dz >= 0 ? { dir: [0, 1], deg: 0 } : { dir: [0, -1], deg: 180 };
};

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
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const d = Math.hypot(points[i]![0] - x, points[i]![2] - z);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  const halfReach = Math.max(2, span * 0.4);
  let iA = bestIdx;
  while (
    iA > 0 &&
    Math.hypot(
      points[iA - 1]![0] - points[bestIdx]![0],
      points[iA - 1]![2] - points[bestIdx]![2],
    ) <= halfReach
  ) {
    iA -= 1;
  }
  let iB = bestIdx;
  while (
    iB < points.length - 1 &&
    Math.hypot(
      points[iB + 1]![0] - points[bestIdx]![0],
      points[iB + 1]![2] - points[bestIdx]![2],
    ) <= halfReach
  ) {
    iB += 1;
  }
  const a = points[Math.max(0, iA === bestIdx && bestIdx > 0 ? bestIdx - 1 : iA)]!;
  const b =
    points[
      Math.min(points.length - 1, iB === bestIdx && bestIdx < points.length - 1 ? bestIdx + 1 : iB)
    ]!;
  const len = Math.hypot(b[0] - a[0], b[2] - a[2]) || 1;
  return snapBridgeDirection((b[0] - a[0]) / len, (b[2] - a[2]) / len).dir;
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
const bridgeDeckParam = (b: BridgeDeckFootprint, wx: number, wz: number): number =>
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

// Road samples query a single bin. Keep exact oriented tests in source order.
export const indexBridgeDecks = (bridges: readonly WorldCompiledBridge[]) => {
  const bins = new WorldSpatialBins<WorldCompiledBridge>(16);
  for (const bridge of bridges) {
    const [x, , z] = bridge.position;
    const [dx, dz] = bridge.direction;
    const rx = (Math.abs(dx) * bridge.span + Math.abs(dz) * bridge.width) * 0.5;
    const rz = (Math.abs(dz) * bridge.span + Math.abs(dx) * bridge.width) * 0.5;
    bins.add({ minX: x - rx, maxX: x + rx, minZ: z - rz, maxZ: z + rz }, bridge);
  }
  return (x: number, z: number) =>
    bins.at(x, z)?.find(({ value }) => isPointOnBridgeDeck(value, x, z))?.value;
};

const isTangentAligned = (
  pts: readonly (readonly [number, number, number])[],
  i: number,
  deck: WorldCompiledBridge,
): boolean => {
  const a = pts[Math.max(0, i - 1)]!;
  const b = pts[Math.min(pts.length - 1, i + 1)]!;
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) return true;
  return Math.abs((dx / len) * deck.direction[0] + (dz / len) * deck.direction[1]) >= 0.45;
};

/** Clamps every road polyline point that lies on a deck of that road to that deck's surface profile. */
export const alignRoadsToBridgeDecks = (
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
): readonly WorldCompiledRoad[] =>
  bridges.length === 0
    ? roads
    : roads.map((road) => {
        const own = bridges.filter((b) => b.roadName === road.name);
        return own.length === 0
          ? road
          : {
              ...road,
              points: road.points.map((p, i) => {
                const deck = findBridgeDeckAt(own, p[0], p[2]);
                return deck && isTangentAligned(road.points, i, deck)
                  ? ([p[0], round2(bridgeDeckHeightAt(deck, p[0], p[2])), p[2]] as const)
                  : p;
              }),
            };
      });
