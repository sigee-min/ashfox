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

export const pushGreedyQuad = (
  buf: GreedyMeshBuffers,
  verts: readonly (readonly [number, number, number])[],
  normal: readonly [number, number, number],
  uvs: readonly (readonly [number, number])[],
  ao: readonly [number, number, number, number],
  rgb: readonly [number, number, number],
  alpha = 1,
): void => {
  const base = buf.positions.length / 3;
  for (let i = 0; i < 4; i += 1) {
    const v = verts[i]!;
    const shade = ao[i]!;
    buf.positions.push(v[0], v[1], v[2]);
    buf.normals.push(normal[0], normal[1], normal[2]);
    buf.uvs.push(uvs[i]![0], uvs[i]![1]);
    buf.colors.push(rgb[0] * shade, rgb[1] * shade, rgb[2] * shade, alpha);
  }
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const WATER_BAND_RGB: readonly (readonly [number, number, number])[] = [
  [0.76, 0.92, 0.96],
  [0.22, 0.68, 0.72],
  [0.14, 0.45, 0.66],
  [0.08, 0.24, 0.48],
];

const classifyWaterBand = (
  cols: readonly VoxelColumnSample[],
  n: number,
  x: number,
  z: number,
): number => {
  const c = cols[z * n + x]!;
  if (c.waterTop <= c.h + 0.05) return -1;
  const depth = Math.max(0, c.waterTop - c.h);
  const shoreNeighbor =
    (x > 0 && cols[z * n + x - 1]!.waterTop <= cols[z * n + x - 1]!.h) ||
    (x + 1 < n && cols[z * n + x + 1]!.waterTop <= cols[z * n + x + 1]!.h) ||
    (z > 0 && cols[(z - 1) * n + x]!.waterTop <= cols[(z - 1) * n + x]!.h) ||
    (z + 1 < n && cols[(z + 1) * n + x]!.waterTop <= cols[(z + 1) * n + x]!.h);
  if (shoreNeighbor && depth <= 2) return 0;
  if (depth <= 3.5) return 1;
  if (depth <= 10) return 2;
  return 3;
};

const isMatchingWaterCell = (
  col: VoxelColumnSample,
  band: number,
  targetLevel: number,
  targetBand: number,
): boolean => band === targetBand && Math.abs(col.waterTop - targetLevel) <= 0.35;

const measureWaterRect = (
  cols: readonly VoxelColumnSample[],
  bands: Int8Array,
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  targetLevel: number,
  targetBand: number,
): readonly [number, number] => {
  let w = 1;
  while (
    x + w < n &&
    !visited[z * n + x + w] &&
    isMatchingWaterCell(cols[z * n + x + w]!, bands[z * n + x + w]!, targetLevel, targetBand)
  ) {
    w += 1;
  }
  let d = 1;
  while (z + d < n) {
    let ok = true;
    for (let dx = 0; dx < w; dx += 1) {
      const idx = (z + d) * n + x + dx;
      if (visited[idx] || !isMatchingWaterCell(cols[idx]!, bands[idx]!, targetLevel, targetBand))
        ok = false;
    }
    if (!ok) break;
    d += 1;
  }
  return [w, d];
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
    pushGreedyQuad(
      buf,
      [
        [bx - perpX, by, bz - perpZ],
        [bx + perpX, by, bz + perpZ],
        [tx + perpX, ty, tz + perpZ],
        [tx - perpX, ty, tz - perpZ],
      ],
      [wf.direction[0] / nLen, 0.25 / nLen, wf.direction[1] / nLen],
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
      [0.95, 0.95, 1, 1],
      [0.72, 0.9, 0.98],
    );
  }
};

const fillWaterBands = (cols: readonly VoxelColumnSample[], n: number): Int8Array => {
  const bands = new Int8Array(n * n);
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) bands[z * n + x] = classifyWaterBand(cols, n, x, z);
  }
  return bands;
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
    for (let dx = 0; dx < w; dx += 1) visited[(z + dz) * n + x + dx] = 1;
  }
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
  const buf: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  const visited = new Uint8Array(n * n);
  const bands = fillWaterBands(cols, n);
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const idx = z * n + x;
      const band = bands[idx]!;
      if (visited[idx] || band < 0) continue;
      const c = cols[idx]!;
      const [w, d] = measureWaterRect(cols, bands, visited, n, x, z, c.waterTop, band);
      markWaterRect(visited, n, x, z, w, d);
      const wy = Math.round(c.waterTop * 4) / 4;
      const [x0, x1] = [originX + x * stepM, originX + (x + w) * stepM];
      const [z0, z1] = [originZ + z * stepM, originZ + (z + d) * stepM];
      pushGreedyQuad(
        buf,
        [
          [x0, wy, z0],
          [x0, wy, z1],
          [x1, wy, z1],
          [x1, wy, z0],
        ],
        [0, 1, 0],
        [
          [0, 0],
          [0, 1],
          [1, 1],
          [1, 0],
        ],
        [1, 1, 1, 1],
        WATER_BAND_RGB[band]!,
      );
    }
  }
  emitWaterfallSheets(product, originX, originZ, n * stepM, buf);
  return buf.indices.length > 0 ? buf : null;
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
