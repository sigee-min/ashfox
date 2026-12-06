import type { WorldProduct } from '../../../../compiler/world/contract';
import { pushQuadDepth, pushQuadFlat, type GreedyMeshBuffers } from './worldBuffer';
import { WATER_FLUSH_OFFSET } from './worldColumns';
import type { RiserDir } from './worldRisers';

const WATER_UV_METRES = 8;
const LOD_SKIRT_OUT_M = 0.15;
const LOD_SKIRT_DROP_M = 0.06;
const ESTUARY_REACH_M = 22;
const LARGE_LAKE_MIN_RADIUS_M = 24;

interface MarineField {
  readonly distM: Float32Array;
  readonly basinY: Float32Array;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

const marineFieldCache = new WeakMap<WorldProduct, MarineField | null>();

const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

const edtPass1D = (
  f: Float32Array,
  yVals: Float32Array,
  stride: number,
  start: number,
  count: number,
): void => {
  const [v, z] = [new Int32Array(count), new Float32Array(count + 1)];
  const [d, bestY] = [new Float32Array(count), new Float32Array(count)];
  let k = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < count; q += 1) {
    const fq = f[start + q * stride]!;
    let s = (fq + q * q - (f[start + v[k]! * stride]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (s <= z[k]!) {
      k -= 1;
      s = (fq + q * q - (f[start + v[k]! * stride]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k += 1;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < count; q += 1) {
    while (z[k + 1]! < q) k += 1;
    const winner = start + v[k]! * stride;
    d[q] = (q - v[k]!) * (q - v[k]!) + f[winner]!;
    bestY[q] = yVals[winner]!;
  }
  for (let q = 0; q < count; q += 1) {
    f[start + q * stride] = d[q]!;
    yVals[start + q * stride] = bestY[q]!;
  }
};

const seedMarineDist = (
  hf: WorldProduct['heightfield'],
  isOcean: boolean,
  largeLakes: WorldProduct['lakes'],
  distM: Float32Array,
  basinY: Float32Array,
): number => {
  const [g, half] = [hf.gridSize, hf.size * 0.5];
  let seedCount = 0;
  for (let iz = 0; iz < g; iz += 1) {
    const wz = -half + iz * hf.cellSize;
    for (let ix = 0; ix < g; ix += 1) {
      const i = iz * g + ix;
      if (hf.riverMask[i]! >= 0.15) continue;
      const [h, wl, wx] = [hf.heights[i]!, hf.waterLevel[i]!, -half + ix * hf.cellSize];
      const seaSeed = isOcean && h <= hf.seaLevel && wl > hf.seaLevel;
      const lakeSeed =
        !seaSeed &&
        wl > h + 0.05 &&
        largeLakes.some((l) => Math.hypot(wx - l.center[0], wz - l.center[1]) <= l.radius + 4);
      if (!seaSeed && !lakeSeed) continue;
      distM[i] = 0;
      basinY[i] = seaSeed ? hf.seaLevel + WATER_FLUSH_OFFSET : wl;
      seedCount += 1;
    }
  }
  return seedCount;
};

const computeMarineField = (product: WorldProduct): MarineField | null => {
  const hf = product.heightfield;
  const isOcean = product.source.terrain.edge === 'ocean';
  const largeLakes = product.lakes.filter((l) => l.radius >= LARGE_LAKE_MIN_RADIUS_M);
  if (!isOcean && largeLakes.length === 0) return null;
  const g = hf.gridSize;
  const distM = new Float32Array(g * g).fill(1e12);
  const basinY = new Float32Array(g * g).fill(hf.seaLevel);
  if (seedMarineDist(hf, isOcean, largeLakes, distM, basinY) === 0) return null;
  for (let iz = 0; iz < g; iz += 1) edtPass1D(distM, basinY, 1, iz * g, g);
  for (let ix = 0; ix < g; ix += 1) edtPass1D(distM, basinY, g, ix, g);
  for (let i = 0; i < distM.length; i += 1) distM[i] = Math.sqrt(distM[i]!) * hf.cellSize;
  return { distM, basinY, gridSize: g, size: hf.size, cellSize: hf.cellSize };
};

const getMarineField = (product: WorldProduct): MarineField | null => {
  if (marineFieldCache.has(product)) return marineFieldCache.get(product)!;
  const field = computeMarineField(product);
  marineFieldCache.set(product, field);
  return field;
};

/** Samples corner `marine ∈ [0, 1]`: `0` on inland rivers, smooth `22m` estuary, `1` on open sea/large lakes. */
export const sampleMarineBlend = (
  product: WorldProduct,
  wx: number,
  wz: number,
  y: number,
  hasRiver: boolean,
): number => {
  const field = getMarineField(product);
  if (!field) return 0;
  const half = field.size * 0.5;
  const gx = Math.max(0, Math.min(field.gridSize - 1.0001, (wx + half) / field.cellSize));
  const gz = Math.max(0, Math.min(field.gridSize - 1.0001, (wz + half) / field.cellSize));
  const [x0, z0, fx, fz] = [
    Math.floor(gx),
    Math.floor(gz),
    gx - Math.floor(gx),
    gz - Math.floor(gz),
  ];
  const [x1, z1] = [Math.min(field.gridSize - 1, x0 + 1), Math.min(field.gridSize - 1, z0 + 1)];
  const [i00, i10, i01, i11] = [
    z0 * field.gridSize + x0,
    z0 * field.gridSize + x1,
    z1 * field.gridSize + x0,
    z1 * field.gridSize + x1,
  ];
  const [d00, d10, d01, d11] = [
    field.distM[i00]!,
    field.distM[i10]!,
    field.distM[i01]!,
    field.distM[i11]!,
  ];
  const dist = (d00 * (1 - fx) + d10 * fx) * (1 - fz) + (d01 * (1 - fx) + d11 * fx) * fz;
  let nearIdx = i00;
  let nearDist = d00;
  for (const [idx, d] of [
    [i10, d10],
    [i01, d01],
    [i11, d11],
  ] as const) {
    if (d < nearDist) {
      nearDist = d;
      nearIdx = idx;
    }
  }
  const elevGate = 1 - smoothstep(0.6, 2.5, y - field.basinY[nearIdx]!);
  if (!hasRiver && dist <= 1e-3 && elevGate > 0.99) return 1;
  return smoothstep(ESTUARY_REACH_M, 0, dist) * elevGate;
};

export const waterRiserCorners = (
  x: number,
  z: number,
  axis: 'x' | 'z',
  sign: number,
): readonly [number, number, number, number, number, number] =>
  axis === 'x'
    ? sign > 0
      ? [x + 1, z + 1, 0, x + 1, z, 2]
      : [x, z, 3, x, z + 1, 1]
    : sign > 0
      ? [x, z + 1, 1, x + 1, z + 1, 0]
      : [x + 1, z, 2, x, z, 3];

/** True when cell `(x, z)` edge along `d` lies on the chunk's outer perimeter. */
export const isChunkBorderEdge = (n: number, x: number, z: number, d: RiserDir): boolean =>
  (d.dx < 0 && x === 0) ||
  (d.dx > 0 && x === n - 1) ||
  (d.dz < 0 && z === 0) ||
  (d.dz > 0 && z === n - 1);

interface SkirtCorner {
  readonly px: number;
  readonly y: number;
  readonly pz: number;
  readonly fx: number;
  readonly fz: number;
  readonly packedDepth: number;
  readonly crestMask: number;
}

/** Emits a 0.15m outward overlap skirt on LOD1/LOD2 chunk water borders to seal 2m-vs-1m seams. */
export const emitLodPerimeterSkirt = (
  buf: GreedyMeshBuffers,
  d: RiserDir,
  cA: SkirtCorner,
  cB: SkirtCorner,
): void => {
  const [oxA, oyA, ozA] = [
    cA.px + d.dx * LOD_SKIRT_OUT_M,
    cA.y - LOD_SKIRT_DROP_M,
    cA.pz + d.dz * LOD_SKIRT_OUT_M,
  ];
  const [oxB, oyB, ozB] = [
    cB.px + d.dx * LOD_SKIRT_OUT_M,
    cB.y - LOD_SKIRT_DROP_M,
    cB.pz + d.dz * LOD_SKIRT_OUT_M,
  ];
  const [ux, uy, uz] = [cB.px - cA.px, cB.y - cA.y, cB.pz - cA.pz];
  const [vx, vy, vz] = [cA.px - oxA, cA.y - oyA, cA.pz - ozA];
  const [nx, ny, nz] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
  const invLen = 1 / (Math.hypot(nx, ny, nz) || 1);
  const s = 1 / WATER_UV_METRES;
  pushQuadFlat(
    ...([buf, oxA, oyA, ozA, oxB, oyB, ozB, cB.px, cB.y, cB.pz, cA.px, cA.y, cA.pz] as const),
    ...([nx * invLen, ny * invLen, nz * invLen] as const),
    ...([oxA * s, ozA * s, oxB * s, ozB * s, cB.px * s, cB.pz * s, cA.px * s, cA.pz * s] as const),
    ...([1, 1, 1, 1, 1, 1, 1] as const),
  );
  buf.uv1?.push(cA.fx, cA.fz, cB.fx, cB.fz, cB.fx, cB.fz, cA.fx, cA.fz);
  pushQuadDepth(buf, cA.packedDepth, cB.packedDepth, cB.packedDepth, cA.packedDepth);
  buf.cascade?.push(cA.crestMask, 0, 0, cB.crestMask, 0, 0, cB.crestMask, 0, 0, cA.crestMask, 0, 0);
};
