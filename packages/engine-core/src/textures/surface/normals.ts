import { writeSobelNormal } from '../procedural/noise';
/** Procedural source-resolution surface of one tile: albedo, height, cavity AO, and roughness. */
export interface TileSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  /** Texel displacement in metres. */
  readonly height: Float32Array;
  readonly reliefDepthM: number;
  readonly ao: ArrayLike<number>;
  readonly roughness: Float32Array;
  /** Optional analytic tangent-space unit normals (3 floats/texel, OpenGL +Y). */
  readonly normals?: Float32Array;
  /** Semantic surface region per pixel. */
  readonly regions: readonly string[];
  /** Whether every pixel carries procedural height and roughness channels. */
  readonly authored: { readonly height: boolean; readonly roughness: boolean };
}

const mod = (v: number, n: number): number => ((v % n) + n) % n;

// Each recipe is periodic and can be packed without any neighbour.
export const resolveTileTexel = (
  tile: string,
  x: number,
  y: number,
  n: number,
): readonly [string, number, number] => [tile, mod(x, n), mod(y, n)];

const paddedHeights = (tile: string, surfaces: ReadonlyMap<string, TileSurface>): Float32Array => {
  const surface = surfaces.get(tile)!;
  const n = surface.size;
  const stride = n + 2;
  const heights = new Float32Array(stride * stride);
  const edgeHeight = (x: number, y: number): number => {
    const [id, sx, sy] = resolveTileTexel(tile, x, y, n);
    return surfaces.get(id)!.height[sy * n + sx]!;
  };
  for (let y = 0; y < n; y++) {
    const offset = (y + 1) * stride;
    heights.set(surface.height.subarray(y * n, (y + 1) * n), offset + 1);
    heights[offset] = edgeHeight(-1, y);
    heights[offset + stride - 1] = edgeHeight(n, y);
  }
  for (let x = -1; x <= n; x++) {
    heights[x + 1] = edgeHeight(x, -1);
    heights[(n + 1) * stride + x + 1] = edgeHeight(x, n);
  }
  return heights;
};

/** Tangent-space normals (OpenGL +Y) from the procedural height field, Sobel at source resolution. */
export const tileSurfaceNormals = (
  tile: string,
  surfaces: ReadonlyMap<string, TileSurface>,
  strength = 1,
): Float32Array => {
  const surface = surfaces.get(tile)!;
  if (surface.normals) return surface.normals;
  const n = surface.size;
  const heights = paddedHeights(tile, surfaces);
  const stride = n + 2;
  const scale = strength * n;
  const out = new Float32Array(n * n * 3);
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const i = (y + 1) * stride + x + 1;
      writeSobelNormal(
        out,
        y * n + x,
        heights[i - stride - 1]!,
        heights[i - stride]!,
        heights[i - stride + 1]!,
        heights[i - 1]!,
        heights[i + 1]!,
        heights[i + stride - 1]!,
        heights[i + stride]!,
        heights[i + stride + 1]!,
        scale,
      );
    }
  }
  return out;
};
