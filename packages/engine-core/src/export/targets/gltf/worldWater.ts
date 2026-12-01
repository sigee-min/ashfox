import { encodeCanonicalPng } from '../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../textures/textureRecipe/raster';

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
  readonly key: string;
  readonly waterTop: number;
}

export const pushGreedyQuad = (
  buf: GreedyMeshBuffers,
  verts: readonly (readonly [number, number, number])[],
  normal: readonly [number, number, number],
  uvs: readonly (readonly [number, number])[],
  ao: readonly [number, number, number, number],
  rgb: readonly [number, number, number],
): void => {
  const base = buf.positions.length / 3;
  for (let i = 0; i < 4; i += 1) {
    const v = verts[i]!;
    const shade = ao[i]!;
    buf.positions.push(v[0], v[1], v[2]);
    buf.normals.push(normal[0], normal[1], normal[2]);
    buf.uvs.push(uvs[i]![0], uvs[i]![1]);
    buf.colors.push(rgb[0] * shade, rgb[1] * shade, rgb[2] * shade, 1);
  }
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const isMatchingWaterCell = (col: VoxelColumnSample, targetLevel: number): boolean =>
  col.waterTop > col.h + 0.05 && Math.abs(col.waterTop - targetLevel) <= 0.35;

const measureWaterRect = (
  cols: readonly VoxelColumnSample[],
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  targetLevel: number,
): readonly [number, number] => {
  let w = 1;
  while (
    x + w < n &&
    !visited[z * n + x + w] &&
    isMatchingWaterCell(cols[z * n + x + w]!, targetLevel)
  ) {
    w += 1;
  }
  let d = 1;
  while (z + d < n) {
    let ok = true;
    for (let dx = 0; dx < w; dx += 1) {
      const idx = (z + d) * n + x + dx;
      if (visited[idx] || !isMatchingWaterCell(cols[idx]!, targetLevel)) ok = false;
    }
    if (!ok) break;
    d += 1;
  }
  return [w, d];
};

/** Emits greedy-merged water surface quads for submerged ocean, lake, and river cells. */
export const emitWaterSurface = (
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
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const idx = z * n + x;
      const c = cols[idx]!;
      if (visited[idx] || c.waterTop <= c.h + 0.05) continue;
      const [w, d] = measureWaterRect(cols, visited, n, x, z, c.waterTop);
      for (let dz = 0; dz < d; dz += 1) {
        for (let dx = 0; dx < w; dx += 1) visited[(z + dz) * n + x + dx] = 1;
      }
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
        [0.16, 0.45, 0.72],
      );
    }
  }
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

/** Generates a deterministic 32x32 surface micro-grain PNG for the 1-draw-call terrain material. */
export const encodeTerrainGrainPng = (): Uint8Array => {
  const [width, height] = [32, 32];
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = 232 + ((((x * 73856093) ^ (y * 19349663)) & 255) % 24);
      const base = (y * width + x) * 4;
      rgba[base] = v;
      rgba[base + 1] = v;
      rgba[base + 2] = v;
      rgba[base + 3] = 255;
    }
  }
  return encodeCanonicalPng(createCanonicalTextureRaster(width, height, rgba));
};
