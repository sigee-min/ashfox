import type { WorldProduct } from '../../../../compiler/world/contract';
import type { WorldRoadSurface } from '../../../../project/world/contract';
import { pushQuadFlat, type GreedyMeshBuffers } from './worldBuffer';
import { getCachedRoadStations, type CachedRoadStations, type RoadStation } from './worldRoadPath';
import { CURB_RGB, ROAD_SURFACE_RGB, SKIRT_RGB, TRAIL_SKIRT_RGB } from './worldSurfaceTable';

export interface RoadRibbonSample {
  readonly y: number;
  readonly isCurb: boolean;
  readonly isTrail: boolean;
  readonly surface: WorldRoadSurface;
  readonly rgb: readonly [number, number, number];
}

const clipAxis = (
  origin: number,
  delta: number,
  lo: number,
  hi: number,
  t: [number, number],
): boolean => {
  if (Math.abs(delta) < 1e-8) return origin >= lo && origin <= hi;
  const a = (lo - origin) / delta;
  const b = (hi - origin) / delta;
  t[0] = Math.max(t[0], Math.min(a, b));
  t[1] = Math.min(t[1], Math.max(a, b));
  return t[0] <= t[1];
};

const clipSegment2d = (
  a: RoadStation,
  b: RoadStation,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): readonly [number, number] | null => {
  const range: [number, number] = [0, 1];
  if (!clipAxis(a.x, b.x - a.x, minX, maxX, range)) return null;
  if (!clipAxis(a.z, b.z - a.z, minZ, maxZ, range)) return null;
  return range[1] - range[0] > 1e-5 ? range : null;
};

const lerpStation = (a: RoadStation, b: RoadStation, t: number): RoadStation => {
  const nx = a.nx + (b.nx - a.nx) * t;
  const nz = a.nz + (b.nz - a.nz) * t;
  const len = Math.hypot(nx, nz) || 1;
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
    floorY: a.floorY + (b.floorY - a.floorY) * t,
    nx: nx / len,
    nz: nz / len,
    s: a.s + (b.s - a.s) * t,
    skip: false,
  };
};

const emitStripQuad = (
  buf: GreedyMeshBuffers,
  a: RoadStation,
  b: RoadStation,
  off0: number,
  dy0: number,
  off1: number,
  dy1: number,
  v0: number,
  v1: number,
  rgb: readonly [number, number, number],
  useFloor0 = false,
  useFloor1 = false,
): void => {
  const [x00, y00, z00] = [a.x + a.nx * off0, useFloor0 ? a.floorY : a.y + dy0, a.z + a.nz * off0];
  const [x10, y10, z10] = [a.x + a.nx * off1, useFloor1 ? a.floorY : a.y + dy1, a.z + a.nz * off1];
  const [x11, y11, z11] = [b.x + b.nx * off1, useFloor1 ? b.floorY : b.y + dy1, b.z + b.nz * off1];
  const [x01, y01, z01] = [b.x + b.nx * off0, useFloor0 ? b.floorY : b.y + dy0, b.z + b.nz * off0];
  const [ux, uy, uz] = [x10 - x00, y10 - y00, z10 - z00];
  const [vx, vy, vz] = [x01 - x00, y01 - y00, z01 - z00];
  const [nx, ny, nz] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
  const nLen = Math.hypot(nx, ny, nz) || 1;
  const [uA, uB] = [a.s * 0.5, b.s * 0.5];
  pushQuadFlat(
    buf,
    x00,
    y00,
    z00,
    x10,
    y10,
    z10,
    x11,
    y11,
    z11,
    x01,
    y01,
    z01,
    nx / nLen,
    ny / nLen,
    nz / nLen,
    uA,
    v0,
    uA,
    v1,
    uB,
    v1,
    uB,
    v0,
    1,
    1,
    1,
    1,
    rgb[0],
    rgb[1],
    rgb[2],
  );
};

const emitRibbonSegment = (
  buf: GreedyMeshBuffers,
  info: CachedRoadStations,
  a: RoadStation,
  b: RoadStation,
): void => {
  const rgb = ROAD_SURFACE_RGB[info.road.surface] ?? ROAD_SURFACE_RGB.cobble;
  const { halfW, curbW, crownH, profileKind } = info;
  const outerW = halfW + curbW;
  const skirtRgb = profileKind === 'road' ? SKIRT_RGB : TRAIL_SKIRT_RGB;
  emitStripQuad(buf, a, b, -outerW, 0, -outerW, 0.04, 0, 0.14, skirtRgb, true, false);
  if (curbW > 0) {
    emitStripQuad(buf, a, b, -outerW, 0.04, -halfW, 0.06, 0, 0.14, CURB_RGB);
  }
  emitStripQuad(buf, a, b, -halfW, 0.06, 0, crownH, 0.14, 0.5, rgb);
  emitStripQuad(buf, a, b, 0, crownH, halfW, 0.06, 0.5, 0.86, rgb);
  if (curbW > 0) {
    emitStripQuad(buf, a, b, halfW, 0.06, outerW, 0.04, 0.86, 1, CURB_RGB);
  }
  emitStripQuad(buf, a, b, outerW, 0.04, outerW, 0, 0.86, 1, skirtRgb, false, true);
};

/** Emits a continuous, smoothly sloped glTF road ribbon mesh clipped to one terrain chunk. */
export const buildChunkRoadRibbon = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  chunkSize: number,
): GreedyMeshBuffers | null => {
  const buf: GreedyMeshBuffers = { positions: [], normals: [], uvs: [], colors: [], indices: [] };
  const maxX = originX + chunkSize;
  const maxZ = originZ + chunkSize;
  for (const info of getCachedRoadStations(product)) {
    for (let i = 1; i < info.stations.length; i += 1) {
      const s0 = info.stations[i - 1]!;
      const s1 = info.stations[i]!;
      if (s0.skip || s1.skip) continue;
      const clip = clipSegment2d(s0, s1, originX, maxX, originZ, maxZ);
      if (!clip) continue;
      emitRibbonSegment(buf, info, lerpStation(s0, s1, clip[0]), lerpStation(s0, s1, clip[1]));
    }
  }
  return buf.indices.length > 0 ? buf : null;
};

const projectToSegment = (
  a: RoadStation,
  b: RoadStation,
  wx: number,
  wz: number,
  outerW: number,
): { readonly dist: number; readonly t: number } | null => {
  if (a.skip || b.skip) return null;
  if (
    wx < Math.min(a.x, b.x) - outerW ||
    wx > Math.max(a.x, b.x) + outerW ||
    wz < Math.min(a.z, b.z) - outerW ||
    wz > Math.max(a.z, b.z) + outerW
  ) {
    return null;
  }
  const [vx, vz] = [b.x - a.x, b.z - a.z];
  const len2 = vx * vx + vz * vz;
  if (len2 <= 1e-8) return null;
  const t = Math.max(0, Math.min(1, ((wx - a.x) * vx + (wz - a.z) * vz) / len2));
  const dist = Math.hypot(wx - (a.x + vx * t), wz - (a.z + vz * t));
  return dist <= outerW ? { dist, t } : null;
};

const findBestOnRoad = (
  info: CachedRoadStations,
  wx: number,
  wz: number,
  bestDist: number,
): { readonly dist: number; readonly sample: RoadRibbonSample } | null => {
  const outerW = info.halfW + info.curbW;
  let curDist = bestDist;
  let best: RoadRibbonSample | null = null;
  for (let i = 1; i < info.stations.length; i += 1) {
    const a = info.stations[i - 1]!;
    const b = info.stations[i]!;
    const hit = projectToSegment(a, b, wx, wz, outerW);
    if (!hit || hit.dist >= curDist) continue;
    curDist = hit.dist;
    const isCurb = hit.dist > info.halfW;
    const crown = isCurb ? 0.04 : info.crownH * (1 - (hit.dist / info.halfW) ** 2);
    best = {
      y: a.y + (b.y - a.y) * hit.t + crown,
      isCurb,
      isTrail: info.profileKind === 'trail',
      surface: info.road.surface,
      rgb: isCurb ? CURB_RGB : (ROAD_SURFACE_RGB[info.road.surface] ?? ROAD_SURFACE_RGB.cobble),
    };
  }
  return best ? { dist: curDist, sample: best } : null;
};

/** Samples the continuous road ribbon elevation and band classification at `(wx, wz)` for 3D QA views. */
export const sampleRoadRibbonAt = (
  product: WorldProduct,
  wx: number,
  wz: number,
): RoadRibbonSample | null => {
  let bestDist = Infinity;
  let bestSample: RoadRibbonSample | null = null;
  for (const info of getCachedRoadStations(product)) {
    if (wx < info.minX || wx > info.maxX || wz < info.minZ || wz > info.maxZ) continue;
    const hit = findBestOnRoad(info, wx, wz, bestDist);
    if (!hit) continue;
    bestDist = hit.dist;
    bestSample = hit.sample;
  }
  return bestSample;
};
