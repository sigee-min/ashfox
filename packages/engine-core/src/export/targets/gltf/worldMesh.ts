import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldProduct,
} from '../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../compiler/world/noise';
import {
  emitWaterSurface,
  encodeTerrainGrainPng,
  mergeGreedyMeshBuffers,
  pushGreedyQuad as pushQuad,
  type GreedyMeshBuffers,
  type VoxelColumnSample as ColumnSample,
} from './worldWater';

export { encodeTerrainGrainPng, mergeGreedyMeshBuffers, type GreedyMeshBuffers };

const BIOME_COLORS: Readonly<Record<WorldBiomeId, readonly [number, number, number]>> = {
  ocean_floor: [0.22, 0.34, 0.42],
  beach_sand: [0.85, 0.78, 0.58],
  temperate_grass: [0.36, 0.58, 0.28],
  temperate_forest: [0.25, 0.46, 0.22],
  alpine_rock: [0.46, 0.48, 0.51],
  snow_peak: [0.92, 0.95, 0.98],
  tundra: [0.54, 0.58, 0.46],
  desert_sand: [0.86, 0.71, 0.45],
  savanna: [0.68, 0.62, 0.32],
  tropical_rainforest: [0.18, 0.44, 0.19],
  volcanic_basalt: [0.23, 0.22, 0.24],
  riverbed: [0.34, 0.39, 0.38],
};

const ROAD_SURFACE_RGB: readonly (readonly [number, number, number])[] = [
  [0.52, 0.5, 0.47], // cobble
  [0.46, 0.34, 0.23], // dirt
  [0.56, 0.57, 0.59], // stone
  [0.6, 0.58, 0.53], // gravel
  [0.82, 0.72, 0.48], // sand
];
const CLIFF_BASALT_RGB: readonly [number, number, number] = [0.26, 0.25, 0.28];

const sampleNearestIdx = (product: WorldProduct, wx: number, wz: number): number => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  return gz * hf.gridSize + gx;
};

const sampleColumn = (product: WorldProduct, wx: number, wz: number): ColumnSample => {
  const hf = product.heightfield;
  const idx = sampleNearestIdx(product, wx, wz);
  const h = Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz));
  const road = hf.roadMask[idx]!;
  const biome = WORLD_BIOME_IDS[hf.biomes[idx]!] ?? 'temperate_grass';
  const roadRgb = ROAD_SURFACE_RGB[hf.roadSurface[idx]!] ?? ROAD_SURFACE_RGB[0]!;
  const rgb: readonly [number, number, number] = road > 0.45 ? roadRgb : BIOME_COLORS[biome];
  const waterRaw = hf.waterLevel[idx]!;
  const waterTop = waterRaw > h + 0.05 ? waterRaw : -1e6;
  const key = `${h}:${Math.round(rgb[0] * 16)}_${Math.round(rgb[1] * 16)}_${Math.round(rgb[2] * 16)}`;
  return { h, rgb, key, waterTop };
};

const columnAoAtCorner = (
  cols: readonly number[],
  stride: number,
  cx: number,
  cz: number,
  h: number,
): number => {
  let occ = 0;
  for (let dz = -1; dz <= 0; dz += 1) {
    for (let dx = -1; dx <= 0; dx += 1) {
      const nx = cx + dx;
      const nz = cz + dz;
      if (nx >= 0 && nz >= 0 && nx < stride && nz < stride && cols[nz * stride + nx]! > h) occ += 1;
    }
  }
  return 1 - occ * 0.11;
};

const cornerAoTuple = (
  heights: readonly number[],
  n: number,
  x: number,
  z: number,
  h: number,
): readonly [number, number, number, number] => [
  columnAoAtCorner(heights, n, x, z, h),
  columnAoAtCorner(heights, n, x, z + 1, h),
  columnAoAtCorner(heights, n, x + 1, z + 1, h),
  columnAoAtCorner(heights, n, x + 1, z, h),
];

const measureGreedyRow = (
  cols: readonly ColumnSample[],
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  key: string,
): number => {
  let w = 1;
  while (x + w < n && !visited[z * n + x + w] && cols[z * n + x + w]!.key === key) w += 1;
  return w;
};

const canExtendGreedyRect = (
  cols: readonly ColumnSample[],
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  w: number,
  key: string,
): boolean => {
  for (let dx = 0; dx < w; dx += 1) {
    const idx = z * n + x + dx;
    if (visited[idx] || cols[idx]!.key !== key) return false;
  }
  return true;
};

const markVisitedRect = (
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  w: number,
  d: number,
): void => {
  for (let dz = 0; dz < d; dz += 1) {
    for (let dx = 0; dx < w; dx += 1) visited[(z + dz) * n + (x + dx)] = 1;
  }
};

const emitGreedyTopQuad = (
  cols: readonly ColumnSample[],
  heights: readonly number[],
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: GreedyMeshBuffers,
): void => {
  const c = cols[z * n + x]!;
  const w = measureGreedyRow(cols, visited, n, x, z, c.key);
  let d = 1;
  while (z + d < n && canExtendGreedyRect(cols, visited, n, x, z + d, w, c.key)) d += 1;
  markVisitedRect(visited, n, x, z, w, d);
  const [x0, x1] = [originX + x * stepM, originX + (x + w) * stepM];
  const [z0, z1] = [originZ + z * stepM, originZ + (z + d) * stepM];
  const [uMax, vMax] = [Math.min(1, w * 0.25), Math.min(1, d * 0.25)];
  pushQuad(
    buf,
    [
      [x0, c.h, z0],
      [x0, c.h, z1],
      [x1, c.h, z1],
      [x1, c.h, z0],
    ],
    [0, 1, 0],
    [
      [0, 0],
      [0, vMax],
      [uMax, vMax],
      [uMax, 0],
    ],
    cornerAoTuple(heights, n, x, z, c.h),
    c.rgb,
  );
};

const greedyTopFaces = (
  cols: readonly ColumnSample[],
  heights: readonly number[],
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: GreedyMeshBuffers,
): void => {
  const visited = new Uint8Array(n * n);
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      if (!visited[z * n + x])
        emitGreedyTopQuad(cols, heights, visited, n, x, z, originX, originZ, stepM, buf);
    }
  }
};

const emitRiserSpan = (
  buf: GreedyMeshBuffers,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  rgb: readonly [number, number, number],
): void => {
  const drop = yTop - yBot;
  const strata = drop >= 2 ? CLIFF_BASALT_RGB : rgb;
  const ao: readonly [number, number, number, number] = [0.76, 0.76, 0.96, 0.96];
  const uMax = Math.min(1, spanLen * 0.25);
  const vMax = Math.min(1, drop * 0.25);
  const uvs: readonly (readonly [number, number])[] = [
    [0, 0],
    [uMax, 0],
    [uMax, vMax],
    [0, vMax],
  ];
  const s1 = startCoord + spanLen;
  const verts: readonly (readonly [number, number, number])[] =
    axis === 'x'
      ? sign > 0
        ? [
            [fixedCoord, yBot, s1],
            [fixedCoord, yBot, startCoord],
            [fixedCoord, yTop, startCoord],
            [fixedCoord, yTop, s1],
          ]
        : [
            [fixedCoord, yBot, startCoord],
            [fixedCoord, yBot, s1],
            [fixedCoord, yTop, s1],
            [fixedCoord, yTop, startCoord],
          ]
      : sign > 0
        ? [
            [startCoord, yBot, fixedCoord],
            [s1, yBot, fixedCoord],
            [s1, yTop, fixedCoord],
            [startCoord, yTop, fixedCoord],
          ]
        : [
            [s1, yBot, fixedCoord],
            [startCoord, yBot, fixedCoord],
            [startCoord, yTop, fixedCoord],
            [s1, yTop, fixedCoord],
          ];
  pushQuad(buf, verts, axis === 'x' ? [sign, 0, 0] : [0, 0, sign], uvs, ao, strata);
};

interface RiserDir {
  readonly dx: number;
  readonly dz: number;
  readonly axis: 'x' | 'z';
  readonly sign: 1 | -1;
}

const riserYBot = (
  product: WorldProduct,
  cols: readonly ColumnSample[],
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  lx: number,
  lz: number,
  d: RiserDir,
): number => {
  const nlx = lx + d.dx;
  const nlz = lz + d.dz;
  const nbH =
    nlx >= 0 && nlz >= 0 && nlx < n && nlz < n
      ? cols[nlz * n + nlx]!.h
      : sampleColumn(product, originX + (nlx + 0.5) * stepM, originZ + (nlz + 0.5) * stepM).h;
  const onEdge = nlx < 0 || nlz < 0 || nlx >= n || nlz >= n;
  return onEdge ? Math.min(nbH, cols[lz * n + lx]!.h - skirtDepth) : nbH;
};

const measureRiserSpan = (
  product: WorldProduct,
  cols: readonly ColumnSample[],
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  d: RiserDir,
  u: number,
  v: number,
  h: number,
  yBot: number,
  key: string,
): number => {
  let span = 1;
  while (v + span < n) {
    const nlx = d.axis === 'x' ? u : v + span;
    const nlz = d.axis === 'x' ? v + span : u;
    const nc = cols[nlz * n + nlx]!;
    const nyBot = riserYBot(product, cols, n, originX, originZ, stepM, skirtDepth, nlx, nlz, d);
    if (nc.h !== h || nyBot !== yBot || nc.key !== key) break;
    span += 1;
  }
  return span;
};

const emitRiserLine = (
  product: WorldProduct,
  cols: readonly ColumnSample[],
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  d: RiserDir,
  u: number,
  buf: GreedyMeshBuffers,
): void => {
  let v = 0;
  while (v < n) {
    const lx = d.axis === 'x' ? u : v;
    const lz = d.axis === 'x' ? v : u;
    const c = cols[lz * n + lx]!;
    const yBot = riserYBot(product, cols, n, originX, originZ, stepM, skirtDepth, lx, lz, d);
    if (c.h <= yBot) {
      v += 1;
      continue;
    }
    const span = measureRiserSpan(
      product,
      cols,
      n,
      originX,
      originZ,
      stepM,
      skirtDepth,
      d,
      u,
      v,
      c.h,
      yBot,
      c.key,
    );
    const fixed = (d.axis === 'x' ? originX : originZ) + (u + (d.sign > 0 ? 1 : 0)) * stepM;
    const start = (d.axis === 'x' ? originZ : originX) + v * stepM;
    emitRiserSpan(buf, d.axis, d.sign, fixed, start, span * stepM, yBot, c.h, c.rgb);
    v += span;
  }
};

const emitVerticalRisers = (
  product: WorldProduct,
  cols: readonly ColumnSample[],
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  buf: GreedyMeshBuffers,
): void => {
  const dirs: readonly RiserDir[] = [
    { dx: 1, dz: 0, axis: 'x', sign: 1 },
    { dx: -1, dz: 0, axis: 'x', sign: -1 },
    { dx: 0, dz: 1, axis: 'z', sign: 1 },
    { dx: 0, dz: -1, axis: 'z', sign: -1 },
  ];
  for (const d of dirs) {
    for (let u = 0; u < n; u += 1) {
      emitRiserLine(product, cols, n, originX, originZ, stepM, skirtDepth, d, u, buf);
    }
  }
};

/** Builds a greedy-meshed voxel terrain mesh (plus optional water plane) for a rectangular world region. */
export const buildGreedyVoxelRegionMesh = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  stepM: number,
  skirtDepth: number,
): {
  readonly terrain: GreedyMeshBuffers;
  readonly water: GreedyMeshBuffers | null;
} => {
  const n = Math.max(1, Math.round(spanM / stepM));
  const actualStep = spanM / n;
  const cols: ColumnSample[] = new Array(n * n);
  const heights: number[] = new Array(n * n);
  for (let lz = 0; lz < n; lz += 1) {
    const wz = originZ + (lz + 0.5) * actualStep;
    for (let lx = 0; lx < n; lx += 1) {
      const sample = sampleColumn(product, originX + (lx + 0.5) * actualStep, wz);
      cols[lz * n + lx] = sample;
      heights[lz * n + lx] = sample.h;
    }
  }
  const terrain: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  greedyTopFaces(cols, heights, n, originX, originZ, actualStep, terrain);
  emitVerticalRisers(product, cols, n, originX, originZ, actualStep, skirtDepth, terrain);
  return {
    terrain,
    water: emitWaterSurface(cols, n, originX, originZ, actualStep),
  };
};
