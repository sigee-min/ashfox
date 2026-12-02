import type { WorldCompiledRoad, WorldProduct } from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import {
  createRoadProfile,
  resolveRoadProfileKind,
  type RoadProfileKind,
} from '../../../../compiler/world/roadGrade';
import type { WorldRoadSurface } from '../../../../project/world/contract';
import { sampleVoxelColumnHeight } from './worldColumns';
import { CURB_RGB, ROAD_SURFACE_RGB, SKIRT_RGB, TRAIL_SKIRT_RGB } from './worldSurfaceTable';
import { pushQuadFlat, type GreedyMeshBuffers } from './worldWater';

export interface RoadStation {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly floorY: number;
  readonly nx: number;
  readonly nz: number;
  readonly s: number;
  readonly skip: boolean;
}

export interface RoadRibbonSample {
  readonly y: number;
  readonly isCurb: boolean;
  readonly isTrail: boolean;
  readonly surface: WorldRoadSurface;
  readonly rgb: readonly [number, number, number];
}

const stationCache = new WeakMap<WorldProduct, readonly CachedRoadStations[]>();

interface CachedRoadStations {
  readonly road: WorldCompiledRoad;
  readonly profileKind: RoadProfileKind;
  readonly halfW: number;
  readonly curbW: number;
  readonly crownH: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly stations: readonly RoadStation[];
}

const isPointOnBridge = (
  product: WorldProduct,
  roadName: string,
  wx: number,
  wz: number,
): boolean => {
  for (const b of product.bridges) {
    if (b.roadName !== roadName) continue;
    const dx = wx - b.position[0];
    const dz = wz - b.position[2];
    const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
    const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
    if (along <= b.span * 0.5 + 0.5 && across <= b.width * 0.5 + 1.5) return true;
  }
  return false;
};

const isStationInWater = (product: WorldProduct, wx: number, wz: number): boolean => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  const idx = gz * hf.gridSize + gx;
  return hf.waterLevel[idx]! > hf.heights[idx]! + 0.2;
};

const sampleCrossGroundRange = (
  product: WorldProduct,
  wx: number,
  wz: number,
  nx: number,
  nz: number,
  spanHalf: number,
): readonly [number, number] => {
  const hf = product.heightfield;
  let maxH = -Infinity;
  let minH = Infinity;
  for (let k = -2; k <= 2; k += 1) {
    const sx = wx + nx * (spanHalf * (k * 0.5));
    const sz = wz + nz * (spanHalf * (k * 0.5));
    const colH = sampleVoxelColumnHeight(product, sx, sz);
    const gridH = Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, sx, sz));
    maxH = Math.max(maxH, colH, gridH);
    minH = Math.min(minH, colH, gridH);
  }
  return [minH, maxH];
};

const smoothEnvelopeElevations = (
  y: Float64Array,
  minY: Float64Array,
  arc: Float64Array,
  slopeLim: number,
): void => {
  const n = y.length;
  for (let pass = 0; pass < 4; pass += 1) {
    for (let i = 1; i < n; i += 1) {
      const ds = arc[i]! - arc[i - 1]!;
      y[i] = Math.max(minY[i]!, y[i]!, y[i - 1]! - ds * slopeLim);
    }
    for (let i = n - 2; i >= 0; i -= 1) {
      const ds = arc[i + 1]! - arc[i]!;
      y[i] = Math.max(minY[i]!, y[i]!, y[i + 1]! - ds * slopeLim);
    }
  }
  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 1; i < n - 1; i += 1) {
      y[i] = Math.max(minY[i]!, y[i - 1]! * 0.25 + y[i]! * 0.5 + y[i + 1]! * 0.25);
    }
  }
};

const collectStationsAndBounds = (
  pts: readonly (readonly [number, number, number])[],
  y: Float64Array,
  minGround: Float64Array,
  normalsX: Float64Array,
  normalsZ: Float64Array,
  arc: Float64Array,
  skips: Uint8Array,
) => {
  let [minX, maxX, minZ, maxZ] = [Infinity, -Infinity, Infinity, -Infinity];
  const stations: RoadStation[] = [];
  for (let i = 0; i < pts.length; i += 1) {
    const [px, , pz] = pts[i]!;
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (pz < minZ) minZ = pz;
    if (pz > maxZ) maxZ = pz;
    stations.push({
      x: px,
      y: y[i]!,
      z: pz,
      floorY: Math.min(minGround[i]!, y[i]!) - 0.55,
      nx: normalsX[i]!,
      nz: normalsZ[i]!,
      s: arc[i]!,
      skip: skips[i] === 1,
    });
  }
  return { stations, minX, maxX, minZ, maxZ };
};

const sampleRoadNodes = (
  product: WorldProduct,
  road: WorldCompiledRoad,
  halfWidthWithCurb: number,
) => {
  const pts = road.points;
  const n = pts.length;
  const arc = new Float64Array(n);
  const y = new Float64Array(n);
  const minY = new Float64Array(n);
  const minGround = new Float64Array(n);
  const normalsX = new Float64Array(n);
  const normalsZ = new Float64Array(n);
  const skips = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const p = pts[i]!;
    if (i > 0) {
      const prev = pts[i - 1]!;
      arc[i] = arc[i - 1]! + Math.hypot(p[0] - prev[0], p[2] - prev[2]);
    }
    const a = pts[Math.max(0, i - 1)]!;
    const b = pts[Math.min(n - 1, i + 1)]!;
    const [tx, tz] = [b[0] - a[0], b[2] - a[2]];
    const tLen = Math.hypot(tx, tz) || 1;
    normalsX[i] = -tz / tLen;
    normalsZ[i] = tx / tLen;
    const [loH, hiH] = sampleCrossGroundRange(
      product,
      p[0],
      p[2],
      normalsX[i]!,
      normalsZ[i]!,
      halfWidthWithCurb,
    );
    minGround[i] = loH;
    minY[i] = hiH + 0.16;
    y[i] = minY[i]!;
    skips[i] =
      isPointOnBridge(product, road.name, p[0], p[2]) || isStationInWater(product, p[0], p[2])
        ? 1
        : 0;
  }
  return { arc, y, minY, minGround, normalsX, normalsZ, skips };
};

const buildSingleRoadStations = (
  product: WorldProduct,
  road: WorldCompiledRoad,
): CachedRoadStations => {
  const profileKind = resolveRoadProfileKind(road.kind, road.routeKind);
  const profile = createRoadProfile(profileKind, road.width, product.heightfield.cellSize);
  const [halfW, curbW] = [profile.coreHalfWidth, profile.curbWidth];
  const crownH = profileKind === 'road' ? 0.14 : 0.04;
  const s = sampleRoadNodes(product, road, halfW + curbW);
  smoothEnvelopeElevations(s.y, s.minY, s.arc, Math.max(0.18, road.maxSlopeLimit * 0.9));
  const c = collectStationsAndBounds(
    road.points,
    s.y,
    s.minGround,
    s.normalsX,
    s.normalsZ,
    s.arc,
    s.skips,
  );
  const pad = halfW + curbW + 1;
  return {
    road,
    profileKind,
    halfW,
    curbW,
    crownH,
    minX: c.minX - pad,
    maxX: c.maxX + pad,
    minZ: c.minZ - pad,
    maxZ: c.maxZ + pad,
    stations: c.stations,
  };
};

const getCachedRoadStations = (product: WorldProduct): readonly CachedRoadStations[] => {
  const existing = stationCache.get(product);
  if (existing) return existing;
  const built = product.roads
    .filter((r) => r.routeKind !== 'ferry' && r.points.length >= 2)
    .map((r) => buildSingleRoadStations(product, r));
  stationCache.set(product, built);
  return built;
};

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
