import type { WorldCompiledRoad, WorldProduct } from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import {
  createRoadProfile,
  resolveRoadProfileKind,
  type RoadProfileKind,
} from '../../../../compiler/world/roadGrade';
import { sampleVoxelColumnHeight } from './worldColumns';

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

export interface CachedRoadStations {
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

const stationCache = new WeakMap<WorldProduct, readonly CachedRoadStations[]>();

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

/** Returns cached smoothed road stations and ground envelopes for one compiled world. */
export const getCachedRoadStations = (product: WorldProduct): readonly CachedRoadStations[] => {
  const existing = stationCache.get(product);
  if (existing) return existing;
  const built = product.roads
    .filter((r) => r.routeKind !== 'ferry' && r.points.length >= 2)
    .map((r) => buildSingleRoadStations(product, r));
  stationCache.set(product, built);
  return built;
};
