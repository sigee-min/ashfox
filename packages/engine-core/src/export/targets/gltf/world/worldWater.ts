import type { WorldProduct } from '../../../../compiler/world/contract';

export interface GreedyMeshBuffers {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly colors: number[];
  readonly indices: number[];
}

export interface VoxelColumnSample {
  readonly h: number;
  readonly rgb: readonly [number, number, number];
  readonly tile: import('./worldAtlas').TerrainAtlasTile;
  readonly key: string;
  readonly waterTop: number;
  readonly portal: boolean;
}

export const pushQuadFlat = (
  buf: GreedyMeshBuffers,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
  x3: number,
  y3: number,
  z3: number,
  nx: number,
  ny: number,
  nz: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  u2: number,
  v2: number,
  u3: number,
  v3: number,
  ao0: number,
  ao1: number,
  ao2: number,
  ao3: number,
  r: number,
  g: number,
  b: number,
  alpha = 1,
): void => {
  const base = buf.positions.length / 3;
  buf.positions.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3);
  buf.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
  buf.uvs.push(u0, v0, u1, v1, u2, v2, u3, v3);
  buf.colors.push(
    r * ao0,
    g * ao0,
    b * ao0,
    alpha,
    r * ao1,
    g * ao1,
    b * ao1,
    alpha,
    r * ao2,
    g * ao2,
    b * ao2,
    alpha,
    r * ao3,
    g * ao3,
    b * ao3,
    alpha,
  );
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

export const pushGreedyQuad = (
  buf: GreedyMeshBuffers,
  verts: readonly (readonly [number, number, number])[],
  normal: readonly [number, number, number],
  uvs: readonly (readonly [number, number])[],
  ao: readonly [number, number, number, number],
  rgb: readonly [number, number, number],
  alpha = 1,
): void => {
  const v0 = verts[0]!;
  const v1 = verts[1]!;
  const v2 = verts[2]!;
  const v3 = verts[3]!;
  const uv0 = uvs[0]!;
  const uv1 = uvs[1]!;
  const uv2 = uvs[2]!;
  const uv3 = uvs[3]!;
  pushQuadFlat(
    buf,
    v0[0],
    v0[1],
    v0[2],
    v1[0],
    v1[1],
    v1[2],
    v2[0],
    v2[1],
    v2[2],
    v3[0],
    v3[1],
    v3[2],
    normal[0],
    normal[1],
    normal[2],
    uv0[0],
    uv0[1],
    uv1[0],
    uv1[1],
    uv2[0],
    uv2[1],
    uv3[0],
    uv3[1],
    ao[0],
    ao[1],
    ao[2],
    ao[3],
    rgb[0],
    rgb[1],
    rgb[2],
    alpha,
  );
};

const WATER_BAND_R = new Float64Array([0.76, 0.22, 0.14, 0.08]);
const WATER_BAND_G = new Float64Array([0.92, 0.68, 0.45, 0.24]);
const WATER_BAND_B = new Float64Array([0.96, 0.72, 0.66, 0.48]);

const classifyWaterBandFromArrays = (
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  x: number,
  z: number,
): number => {
  const idx = z * n + x;
  const h = heights[idx]!;
  const wt = waterTops[idx]!;
  if (wt <= h + 0.05) return -1;
  const depth = Math.max(0, wt - h);
  const shoreNeighbor =
    (x > 0 && waterTops[idx - 1]! <= heights[idx - 1]!) ||
    (x + 1 < n && waterTops[idx + 1]! <= heights[idx + 1]!) ||
    (z > 0 && waterTops[idx - n]! <= heights[idx - n]!) ||
    (z + 1 < n && waterTops[idx + n]! <= heights[idx + n]!);
  if (shoreNeighbor && depth <= 2) return 0;
  if (depth <= 3.5) return 1;
  if (depth <= 10) return 2;
  return 3;
};

const isMatchingWaterCell = (
  waterTop: number,
  band: number,
  targetLevel: number,
  targetBand: number,
): boolean => band === targetBand && Math.abs(waterTop - targetLevel) <= 0.35;

const measureWaterWidth = (
  waterTops: Float32Array,
  bands: Int8Array,
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  targetLevel: number,
  targetBand: number,
): number => {
  let w = 1;
  const rowBase = z * n + x;
  while (
    x + w < n &&
    !visited[rowBase + w] &&
    isMatchingWaterCell(waterTops[rowBase + w]!, bands[rowBase + w]!, targetLevel, targetBand)
  ) {
    w += 1;
  }
  return w;
};

const canExtendWaterRow = (
  waterTops: Float32Array,
  bands: Int8Array,
  visited: Uint8Array,
  rowBase: number,
  w: number,
  targetLevel: number,
  targetBand: number,
): boolean => {
  for (let dx = 0; dx < w; dx += 1) {
    const idx = rowBase + dx;
    if (visited[idx] || !isMatchingWaterCell(waterTops[idx]!, bands[idx]!, targetLevel, targetBand))
      return false;
  }
  return true;
};

const emitWaterfallSheets = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  buf: GreedyMeshBuffers,
): void => {
  for (const wf of product.waterfalls) {
    if (
      wf.top[0] < originX ||
      wf.top[0] >= originX + spanM ||
      wf.top[2] < originZ ||
      wf.top[2] >= originZ + spanM
    ) {
      continue;
    }
    const perpX = -wf.direction[1] * wf.width * 0.5;
    const perpZ = wf.direction[0] * wf.width * 0.5;
    const [tx, ty, tz] = wf.top;
    const [bx, by, bz] = wf.bottom;
    const nLen = Math.hypot(wf.direction[0], 0.25, wf.direction[1]) || 1;
    pushQuadFlat(
      buf,
      bx - perpX,
      by,
      bz - perpZ,
      bx + perpX,
      by,
      bz + perpZ,
      tx + perpX,
      ty,
      tz + perpZ,
      tx - perpX,
      ty,
      tz - perpZ,
      wf.direction[0] / nLen,
      0.25 / nLen,
      wf.direction[1] / nLen,
      0,
      0,
      1,
      0,
      1,
      1,
      0,
      1,
      0.95,
      0.95,
      1,
      1,
      0.72,
      0.9,
      0.98,
    );
  }
};

const fillWaterBandsFromArrays = (
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  bands: Int8Array,
): void => {
  for (let z = 0; z < n; z += 1) {
    const rowBase = z * n;
    for (let x = 0; x < n; x += 1) {
      bands[rowBase + x] = classifyWaterBandFromArrays(heights, waterTops, n, x, z);
    }
  }
};

const markWaterRect = (
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  w: number,
  d: number,
): void => {
  for (let dz = 0; dz < d; dz += 1) {
    const rowBase = (z + dz) * n + x;
    for (let dx = 0; dx < w; dx += 1) visited[rowBase + dx] = 1;
  }
};

const emitWaterQuad = (
  buf: GreedyMeshBuffers,
  originX: number,
  originZ: number,
  stepM: number,
  x: number,
  z: number,
  w: number,
  d: number,
  waterTop: number,
  band: number,
): void => {
  const wy = Math.round(waterTop * 4) / 4;
  const x0 = originX + x * stepM;
  const x1 = originX + (x + w) * stepM;
  const z0 = originZ + z * stepM;
  const z1 = originZ + (z + d) * stepM;
  pushQuadFlat(
    buf,
    x0,
    wy,
    z0,
    x0,
    wy,
    z1,
    x1,
    wy,
    z1,
    x1,
    wy,
    z0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    1,
    1,
    1,
    0,
    1,
    1,
    1,
    1,
    WATER_BAND_R[band]!,
    WATER_BAND_G[band]!,
    WATER_BAND_B[band]!,
  );
};

const emitWaterRectAt = (
  buf: GreedyMeshBuffers,
  waterTops: Float32Array,
  bands: Int8Array,
  visited: Uint8Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  x: number,
  z: number,
): void => {
  const idx = z * n + x;
  const band = bands[idx]!;
  if (visited[idx] || band < 0) return;
  const waterTop = waterTops[idx]!;
  const w = measureWaterWidth(waterTops, bands, visited, n, x, z, waterTop, band);
  let d = 1;
  while (
    z + d < n &&
    canExtendWaterRow(waterTops, bands, visited, (z + d) * n + x, w, waterTop, band)
  ) {
    d += 1;
  }
  markWaterRect(visited, n, x, z, w, d);
  emitWaterQuad(buf, originX, originZ, stepM, x, z, w, d, waterTop, band);
};

/** Emits greedy-merged depth/foam water surface quads from flat typed column arrays. */
export const emitWaterSurfaceFromArrays = (
  product: WorldProduct,
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  visitedScratch?: Uint8Array,
  bandsScratch?: Int8Array,
): GreedyMeshBuffers | null => {
  const count = n * n;
  const buf: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  const visited =
    visitedScratch && visitedScratch.length >= count ? visitedScratch : new Uint8Array(count);
  visited.fill(0, 0, count);
  const bands = bandsScratch && bandsScratch.length >= count ? bandsScratch : new Int8Array(count);
  fillWaterBandsFromArrays(heights, waterTops, n, bands);
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      emitWaterRectAt(buf, waterTops, bands, visited, n, originX, originZ, stepM, x, z);
    }
  }
  emitWaterfallSheets(product, originX, originZ, n * stepM, buf);
  return buf.indices.length > 0 ? buf : null;
};

/** Emits greedy-merged depth/foam water surface quads and geometric waterfall cascades. */
export const emitWaterSurface = (
  product: WorldProduct,
  cols: readonly VoxelColumnSample[],
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
): GreedyMeshBuffers | null => {
  const count = n * n;
  const heights = new Float32Array(count);
  const waterTops = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    const c = cols[i]!;
    heights[i] = c.h;
    waterTops[i] = c.waterTop;
  }
  return emitWaterSurfaceFromArrays(product, heights, waterTops, n, originX, originZ, stepM);
};

const appendNumbers = (dst: number[], src: readonly number[]): void => {
  for (let i = 0; i < src.length; i += 1) dst.push(src[i]!);
};

/** Merges secondary greedy mesh buffers (such as water) into primary terrain buffers. */
export const mergeGreedyMeshBuffers = (
  primary: GreedyMeshBuffers,
  extra: GreedyMeshBuffers | null,
): GreedyMeshBuffers => {
  if (!extra || extra.indices.length === 0) return primary;
  const positions = primary.positions.slice();
  const normals = primary.normals.slice();
  const uvs = primary.uvs.slice();
  const colors = primary.colors.slice();
  const indices = primary.indices.slice();
  const base = positions.length / 3;
  appendNumbers(positions, extra.positions);
  appendNumbers(normals, extra.normals);
  appendNumbers(uvs, extra.uvs);
  appendNumbers(colors, extra.colors);
  for (let i = 0; i < extra.indices.length; i += 1) indices.push(extra.indices[i]! + base);
  return { positions, normals, uvs, colors, indices };
};
