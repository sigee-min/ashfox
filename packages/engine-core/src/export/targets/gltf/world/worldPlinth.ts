import type { WorldCompiledPlinth } from '../../../../compiler/world/contract';
import { atlasTileUvRect } from './worldAtlas';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { aoQuadUv1 } from './worldTerrainAo';

const PLINTH_COLLAR_M = 0.3;
const PLINTH_LIP_M = 0.08;
const STRIP_LEN_M = 1.0;
const COURSE_H_M = 1.0;

interface PlinthCorner {
  readonly x: number;
  readonly z: number;
  readonly botY: number;
}

const rotatedPlinthCorners = (
  plinth: WorldCompiledPlinth,
  pad: number,
): readonly PlinthCorner[] => {
  const rad = (plinth.facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  const hw = plinth.footprint[0] * 0.5 + pad;
  const hd = plinth.footprint[1] * 0.5 + pad;
  const local: readonly (readonly [number, number])[] = [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ];
  return local.map(([lx, lz], i) => ({
    x: plinth.center[0] + c * lx + s * lz,
    z: plinth.center[1] - s * lx + c * lz,
    botY: plinth.cornerBottoms[i] ?? plinth.bottomY,
  }));
};

const inChunkRect = (
  mx: number,
  mz: number,
  originX: number,
  originZ: number,
  spanM: number,
): boolean => mx >= originX && mx < originX + spanM && mz >= originZ && mz < originZ + spanM;

const emitWallCourseQuads = (
  buf: TerrainMeshBuffers,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  bot0: number,
  bot1: number,
  topY: number,
  normal: readonly [number, number, number],
  rect: readonly [number, number, number, number],
): void => {
  const [u0, v0, u1, v1] = rect;
  const minBot = Math.min(bot0, bot1);
  const totalDrop = Math.max(0.1, topY - minBot);
  const vSegs = Math.max(1, Math.ceil(totalDrop / COURSE_H_M));
  const vSpan = v1 - v0;
  const vAt = (bandTop: number, y: number): number =>
    v0 + vSpan * Math.min(1, Math.max(0, (bandTop - y) / COURSE_H_M));
  const aoAt = (y: number): number =>
    0.72 + 0.24 * Math.min(1, Math.max(0, (y - minBot) / totalDrop));
  for (let s = 0; s < vSegs; s += 1) {
    const bandTop = topY - s * COURSE_H_M;
    const bandBot = bandTop - COURSE_H_M;
    const y0b = Math.max(bot0, bandTop);
    const y0a = Math.max(bot0, bandBot);
    const y1b = Math.max(bot1, bandTop);
    const y1a = Math.max(bot1, bandBot);
    if (y0b <= y0a + 1e-5 && y1b <= y1a + 1e-5) continue;
    pushTerrainQuad(
      buf,
      [x0, y0a, z0, x0, y0b, z0, x1, y1b, z1, x1, y1a, z1],
      normal,
      [u0, vAt(bandTop, y0a), u0, vAt(bandTop, y0b), u1, vAt(bandTop, y1b), u1, vAt(bandTop, y1a)],
      aoQuadUv1(aoAt(y0a), aoAt(y0b), aoAt(y1b), aoAt(y1a)),
    );
  }
};

const emitEdgeStrips = (
  a: PlinthCorner,
  b: PlinthCorner,
  topY: number,
  rect: readonly [number, number, number, number],
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
  inward = false,
): void => {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) return;
  const normal: readonly [number, number, number] = inward
    ? [-dz / len, 0, dx / len]
    : [dz / len, 0, -dx / len];
  const segs = Math.max(1, Math.round(len / STRIP_LEN_M));
  for (let i = 0; i < segs; i += 1) {
    const t0 = i / segs;
    const t1 = (i + 1) / segs;
    const x0 = a.x + dx * t0;
    const z0 = a.z + dz * t0;
    const x1 = a.x + dx * t1;
    const z1 = a.z + dz * t1;
    if (!inChunkRect((x0 + x1) * 0.5, (z0 + z1) * 0.5, originX, originZ, spanM)) continue;
    const bot0 = a.botY + (b.botY - a.botY) * t0;
    const bot1 = a.botY + (b.botY - a.botY) * t1;
    const [sx0, sz0, sx1, sz1, sb0, sb1] = inward
      ? [x1, z1, x0, z0, bot1, bot0]
      : [x0, z0, x1, z1, bot0, bot1];
    emitWallCourseQuads(buf, sx0, sz0, sx1, sz1, sb0, sb1, topY, normal, rect);
  }
};

const lerpCorner = (a: PlinthCorner, b: PlinthCorner, t: number): readonly [number, number] => [
  a.x + (b.x - a.x) * t,
  a.z + (b.z - a.z) * t,
];

const emitCollarTopEdge = (
  inA: PlinthCorner,
  inB: PlinthCorner,
  outA: PlinthCorner,
  outB: PlinthCorner,
  topY: number,
  rect: readonly [number, number, number, number],
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  const len = Math.hypot(outB.x - outA.x, outB.z - outA.z);
  if (len < 1e-4) return;
  const segs = Math.max(1, Math.round(len / STRIP_LEN_M));
  const [u0, v0, u1, v1] = rect;
  const vb = v0 + (v1 - v0) * Math.min(1, PLINTH_COLLAR_M);
  const uv = [u0, v0, u0, vb, u1, vb, u1, v0];
  const uv1 = aoQuadUv1(0.92, 0.84, 0.84, 0.92);
  for (let i = 0; i < segs; i += 1) {
    const t0 = i / segs;
    const t1 = (i + 1) / segs;
    const [ix0, iz0] = lerpCorner(inA, inB, t0);
    const [ix1, iz1] = lerpCorner(inA, inB, t1);
    const [ox0, oz0] = lerpCorner(outA, outB, t0);
    const [ox1, oz1] = lerpCorner(outA, outB, t1);
    const mx = (ix0 + ix1 + ox0 + ox1) * 0.25;
    const mz = (iz0 + iz1 + oz0 + oz1) * 0.25;
    if (!inChunkRect(mx, mz, originX, originZ, spanM)) continue;
    pushTerrainQuad(
      buf,
      [ox0, topY, oz0, ix0, topY, iz0, ix1, topY, iz1, ox1, topY, oz1],
      [0, 1, 0],
      uv,
      uv1,
    );
  }
};

/**
 * Emits stone foundation plinths / retaining skirts underneath downhill building edges into the
 * chunk terrain buffer so structures never float or clip on slopes.
 */
export const emitVillagePlinthGeometry = (
  plinth: WorldCompiledPlinth,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  const reach = Math.hypot(plinth.footprint[0], plinth.footprint[1]) * 0.5 + 2;
  if (
    plinth.center[0] + reach < originX ||
    plinth.center[0] - reach > originX + spanM ||
    plinth.center[1] + reach < originZ ||
    plinth.center[1] - reach > originZ + spanM
  ) {
    return;
  }
  const rect = atlasTileUvRect('cobble_road');
  const outer = rotatedPlinthCorners(plinth, PLINTH_COLLAR_M);
  const inner = rotatedPlinthCorners(plinth, 0).map((c) =>
    plinth.hasBasement && plinth.basementFloorY !== undefined
      ? { ...c, botY: Math.min(c.botY, plinth.basementFloorY) }
      : c,
  );
  const topY = plinth.topY + PLINTH_LIP_M;
  for (let i = 0; i < 4; i += 1) {
    const j = (i + 1) % 4;
    emitEdgeStrips(outer[i]!, outer[j]!, topY, rect, buf, originX, originZ, spanM);
    if (plinth.hasBasement) {
      emitEdgeStrips(inner[i]!, inner[j]!, topY, rect, buf, originX, originZ, spanM, true);
    }
    emitCollarTopEdge(
      inner[i]!,
      inner[j]!,
      outer[i]!,
      outer[j]!,
      topY,
      rect,
      buf,
      originX,
      originZ,
      spanM,
    );
  }
};
