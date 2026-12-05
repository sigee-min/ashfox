import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldProduct,
} from '../../../../compiler/world/contract';
import { atlasTileUvRect } from './worldAtlas';
import { TERRAIN_TILE_FAMILIES } from './worldAtlasPbr';
import { emit3dBridgeGeometry } from './worldBridge';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { aoQuadUv1 } from './worldTerrainAo';

/**
 * Emits the explicitly declared 3D bridge (deck top/soffit, side aprons, parapets, end caps,
 * abutments, and riverbed support piers) split across chunks by segment midpoint.
 */
export const emitExplicitBridgeGeometry = (
  bridge: WorldCompiledBridge,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
  product?: WorldProduct,
): void => emit3dBridgeGeometry(bridge, buf, originX, originZ, spanM, product);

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
  uv: readonly number[],
  buf: TerrainMeshBuffers,
  isTerminal: boolean,
): void => {
  const [dx, dz] = [b.center[0] - a.center[0], b.center[2] - a.center[2]];
  const len = Math.hypot(dx, dz) || 1;
  const [fx, fz] = [dx / len, dz / len];
  const [nx, nz] = [-fz, fx];
  const wallUv1 = aoQuadUv1(0.64, 0.74, 0.74, 0.64);
  pushTerrainQuad(
    buf,
    [
      [a.center[0] + pA[0], a.floorY, a.center[2] + pA[1]],
      [a.center[0] + pA[0], a.ceilingY, a.center[2] + pA[1]],
      [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
      [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
    ].flat(),
    [-nx, 0, -nz],
    uv,
    wallUv1,
  );
  pushTerrainQuad(
    buf,
    [
      [a.center[0] - pA[0], a.floorY, a.center[2] - pA[1]],
      [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
      [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
      [a.center[0] - pA[0], a.ceilingY, a.center[2] - pA[1]],
    ].flat(),
    [nx, 0, nz],
    uv,
    aoQuadUv1(0.64, 0.64, 0.74, 0.74),
  );
  if (isTerminal) {
    pushTerrainQuad(
      buf,
      [
        [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
        [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
        [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
        [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
      ].flat(),
      [-fx, 0, -fz],
      uv,
      aoQuadUv1(0.62, 0.62, 0.68, 0.68),
    );
  }
};

/** Emits interior floor, ceiling, inward sidewalls, and terminal cap for carved caves. */
export const emitCaveInteriorQuads = (
  cave: WorldCompiledCave,
  buf: TerrainMeshBuffers,
  originX = -Infinity,
  originZ = -Infinity,
  spanM = Infinity,
): void => {
  for (let i = 1; i < cave.segments.length; i += 1) {
    const a = cave.segments[i - 1]!;
    const b = cave.segments[i]!;
    if (b.breakBefore) continue;
    // u runs along the segment, so consecutive segments step to the next family window.
    const window =
      TERRAIN_TILE_FAMILIES.cave_stone[(i - 1) % TERRAIN_TILE_FAMILIES.cave_stone.length]!;
    const [u0, v0, u1, v1] = atlasTileUvRect(window);
    const uv: readonly number[] = [u0, v0, u0, v1, u1, v1, u1, v0];
    const mx = (a.center[0] + b.center[0]) * 0.5;
    const mz = (a.center[2] + b.center[2]) * 0.5;
    if (mx < originX || mx >= originX + spanM || mz < originZ || mz >= originZ + spanM) continue;
    const pA = caveSegmentPerp(cave.segments, i - 1);
    const pB = caveSegmentPerp(cave.segments, i);
    pushTerrainQuad(
      buf,
      [
        [a.center[0] - pA[0], a.floorY, a.center[2] - pA[1]],
        [a.center[0] + pA[0], a.floorY, a.center[2] + pA[1]],
        [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
        [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
      ].flat(),
      [0, 1, 0],
      uv,
      aoQuadUv1(0.72),
    );
    pushTerrainQuad(
      buf,
      [
        [a.center[0] + pA[0], a.ceilingY, a.center[2] + pA[1]],
        [a.center[0] - pA[0], a.ceilingY, a.center[2] - pA[1]],
        [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
        [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
      ].flat(),
      [0, -1, 0],
      uv,
      aoQuadUv1(0.62),
    );
    const runEnd = i === cave.segments.length - 1 || Boolean(cave.segments[i + 1]?.breakBefore);
    emitCaveWallQuads(a, b, pA, pB, uv, buf, runEnd);
  }
};
