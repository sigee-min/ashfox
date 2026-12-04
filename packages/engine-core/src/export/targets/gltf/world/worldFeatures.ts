import type { WorldCompiledBridge, WorldCompiledCave } from '../../../../compiler/world/contract';
import { bridgeDeckHeightAt } from '../../../../compiler/world/bridgeDeck';
import { atlasTileUvRect } from './worldAtlas';
import { pushGreedyQuad, type GreedyMeshBuffers } from './worldBuffer';

/** Deck segment length; each segment belongs to the region holding its midpoint. */
const DECK_SEGMENT_M = 2;

/**
 * Emits the explicitly declared bridge deck as a strip following `bridgeDeckHeightAt`, so the
 * mesh, nav nodes and road share one surface. Only segments whose midpoint lies in the region
 * `[originX, originX + spanM) x [originZ, originZ + spanM)` are emitted, so a deck straddling a
 * chunk border is split across chunks instead of vanishing with its centre chunk.
 */
export const emitExplicitBridgeGeometry = (
  bridge: WorldCompiledBridge,
  buf: GreedyMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  const [u0, v0, u1, v1] = atlasTileUvRect(
    bridge.style === 'timber' ? 'bridge_timber' : 'bridge_arch',
  );
  const [cx, , cz] = bridge.position;
  const [dx, dz] = bridge.direction;
  const [px, pz] = [-dz * bridge.width * 0.5, dx * bridge.width * 0.5];
  const segments = Math.max(2, Math.ceil(bridge.span / DECK_SEGMENT_M));
  const at = (t: number): readonly [number, number, number] => {
    const along = (t - 0.5) * bridge.span;
    const x = cx + dx * along;
    const z = cz + dz * along;
    return [x, bridgeDeckHeightAt(bridge, x, z), z];
  };
  for (let i = 0; i < segments; i += 1) {
    const a = at(i / segments);
    const b = at((i + 1) / segments);
    const [mx, mz] = [(a[0] + b[0]) * 0.5, (a[2] + b[2]) * 0.5];
    if (mx < originX || mx >= originX + spanM || mz < originZ || mz >= originZ + spanM) continue;
    const slope = (b[1] - a[1]) / (bridge.span / segments);
    const nLen = Math.hypot(slope, 1);
    pushGreedyQuad(
      buf,
      [
        [a[0] - px, a[1], a[2] - pz],
        [a[0] + px, a[1], a[2] + pz],
        [b[0] + px, b[1], b[2] + pz],
        [b[0] - px, b[1], b[2] - pz],
      ],
      [(-dx * slope) / nLen, 1 / nLen, (-dz * slope) / nLen],
      [
        [u0, v0],
        [u0, v1],
        [u1, v1],
        [u1, v0],
      ],
      [1, 1, 1, 1],
      [1, 1, 1],
    );
  }
};

const caveSegmentPerp = (
  segments: WorldCompiledCave['segments'],
  idx: number,
): readonly [number, number] => {
  const cur = segments[idx]!;
  const prev = !cur.breakBefore && idx > 0 ? segments[idx - 1]! : cur;
  const nextCand = idx + 1 < segments.length ? segments[idx + 1]! : undefined;
  const next = nextCand && !nextCand.breakBefore ? nextCand : cur;
  const dx = next.center[0] - prev.center[0];
  const dz = next.center[2] - prev.center[2];
  const len = Math.hypot(dx, dz) || 1;
  return [(-dz / len) * cur.radius, (dx / len) * cur.radius];
};

const emitCaveWallQuads = (
  a: WorldCompiledCave['segments'][number],
  b: WorldCompiledCave['segments'][number],
  pA: readonly [number, number],
  pB: readonly [number, number],
  uv: readonly (readonly [number, number])[],
  buf: GreedyMeshBuffers,
  isTerminal: boolean,
): void => {
  const [dx, dz] = [b.center[0] - a.center[0], b.center[2] - a.center[2]];
  const len = Math.hypot(dx, dz) || 1;
  const [fx, fz] = [dx / len, dz / len];
  const [nx, nz] = [-fz, fx];
  const ao: readonly [number, number, number, number] = [0.65, 0.72, 0.72, 0.65];
  const rgb: readonly [number, number, number] = [0.82, 0.84, 0.9];
  pushGreedyQuad(
    buf,
    [
      [a.center[0] + pA[0], a.floorY, a.center[2] + pA[1]],
      [a.center[0] + pA[0], a.ceilingY, a.center[2] + pA[1]],
      [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
      [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
    ],
    [-nx, 0, -nz],
    uv,
    ao,
    rgb,
  );
  pushGreedyQuad(
    buf,
    [
      [a.center[0] - pA[0], a.floorY, a.center[2] - pA[1]],
      [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
      [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
      [a.center[0] - pA[0], a.ceilingY, a.center[2] - pA[1]],
    ],
    [nx, 0, nz],
    uv,
    ao,
    rgb,
  );
  if (isTerminal) {
    pushGreedyQuad(
      buf,
      [
        [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
        [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
        [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
        [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
      ],
      [-fx, 0, -fz],
      uv,
      ao,
      rgb,
    );
  }
};

/** Emits interior floor, ceiling, inward sidewalls, and terminal cap for carved caves. */
export const emitCaveInteriorQuads = (
  cave: WorldCompiledCave,
  buf: GreedyMeshBuffers,
  originX = -Infinity,
  originZ = -Infinity,
  spanM = Infinity,
): void => {
  const [u0, v0, u1, v1] = atlasTileUvRect('cave_stone');
  const uv: readonly (readonly [number, number])[] = [
    [u0, v0],
    [u0, v1],
    [u1, v1],
    [u1, v0],
  ];
  for (let i = 1; i < cave.segments.length; i += 1) {
    const a = cave.segments[i - 1]!;
    const b = cave.segments[i]!;
    if (b.breakBefore) continue;
    const mx = (a.center[0] + b.center[0]) * 0.5;
    const mz = (a.center[2] + b.center[2]) * 0.5;
    if (mx < originX || mx >= originX + spanM || mz < originZ || mz >= originZ + spanM) continue;
    const pA = caveSegmentPerp(cave.segments, i - 1);
    const pB = caveSegmentPerp(cave.segments, i);
    pushGreedyQuad(
      buf,
      [
        [a.center[0] - pA[0], a.floorY, a.center[2] - pA[1]],
        [a.center[0] + pA[0], a.floorY, a.center[2] + pA[1]],
        [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
        [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
      ],
      [0, 1, 0],
      uv,
      [0.75, 0.75, 0.75, 0.75],
      [0.9, 0.9, 0.95],
    );
    pushGreedyQuad(
      buf,
      [
        [a.center[0] + pA[0], a.ceilingY, a.center[2] + pA[1]],
        [a.center[0] - pA[0], a.ceilingY, a.center[2] - pA[1]],
        [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
        [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
      ],
      [0, -1, 0],
      uv,
      [0.65, 0.65, 0.65, 0.65],
      [0.85, 0.85, 0.9],
    );
    const runEnd = i === cave.segments.length - 1 || Boolean(cave.segments[i + 1]?.breakBefore);
    emitCaveWallQuads(a, b, pA, pB, uv, buf, runEnd);
  }
};
