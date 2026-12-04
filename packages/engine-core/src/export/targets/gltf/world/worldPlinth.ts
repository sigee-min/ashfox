import type { WorldCompiledPlinth } from '../../../../compiler/world/contract';
import { atlasTileUvRect } from './worldAtlas';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';

const PLINTH_COLLAR_M = 0.3;
const PLINTH_LIP_M = 0.08;
const STRIP_LEN_M = 1.0;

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

const emitEdgeStrips = (
  a: PlinthCorner,
  b: PlinthCorner,
  topY: number,
  uv: readonly number[],
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) return;
  // Counter-clockwise corner order (-hw,-hd) -> (hw,-hd) -> (hw,hd) -> (-hw,hd): outward normal is (dz, -dx) in XZ.
  const [nx, nz] = [dz / len, -dx / len];
  const segs = Math.max(1, Math.ceil(len / STRIP_LEN_M));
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
    pushTerrainQuad(buf, [x0, bot0, z0, x0, topY, z0, x1, topY, z1, x1, bot1, z1], [nx, 0, nz], uv);
  }
};

const emitCollarTopEdge = (
  inA: PlinthCorner,
  inB: PlinthCorner,
  outA: PlinthCorner,
  outB: PlinthCorner,
  topY: number,
  uv: readonly number[],
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  const mx = (inA.x + inB.x + outA.x + outB.x) * 0.25;
  const mz = (inA.z + inB.z + outA.z + outB.z) * 0.25;
  if (!inChunkRect(mx, mz, originX, originZ, spanM)) return;
  pushTerrainQuad(
    buf,
    [outA.x, topY, outA.z, inA.x, topY, inA.z, inB.x, topY, inB.z, outB.x, topY, outB.z],
    [0, 1, 0],
    uv,
  );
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
  const [u0, v0, u1, v1] = atlasTileUvRect('alpine_cliff');
  const uv: readonly number[] = [u0, v0, u0, v1, u1, v1, u1, v0];
  const outer = rotatedPlinthCorners(plinth, PLINTH_COLLAR_M);
  const inner = rotatedPlinthCorners(plinth, 0);
  const topY = plinth.topY + PLINTH_LIP_M;
  for (let i = 0; i < 4; i += 1) {
    const j = (i + 1) % 4;
    emitEdgeStrips(outer[i]!, outer[j]!, topY, uv, buf, originX, originZ, spanM);
    emitCollarTopEdge(
      inner[i]!,
      inner[j]!,
      outer[i]!,
      outer[j]!,
      topY,
      uv,
      buf,
      originX,
      originZ,
      spanM,
    );
  }
};
