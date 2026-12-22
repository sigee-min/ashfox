import { writeSobelNormal } from '../procedural/noise';
/** Procedural source-resolution surface of one tile: albedo, height, cavity AO, basin potential, and roughness. */
export interface TileSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  /** Texel displacement in metres. */
  readonly height: Float32Array;
  readonly reliefDepthM: number;
  readonly ao: ArrayLike<number>;
  /** Static concavity-derived puddle basin potential in [0, 1]. */
  readonly basinPotential?: Float32Array;
  readonly roughness: Float32Array;
  /** Optional analytic tangent-space unit normals (3 floats/texel, OpenGL +Y). */
  readonly normals?: Float32Array;
  /** Semantic surface region per pixel. */
  readonly regions: readonly string[];
  /** Whether every pixel carries procedural height and roughness channels. */
  readonly authored: { readonly height: boolean; readonly roughness: boolean };
}

/** Tangent-space normals (OpenGL +Y) from the procedural height field, Sobel at source resolution. */
export const tileSurfaceNormals = (
  tile: string,
  surfaces: ReadonlyMap<string, TileSurface>,
  strength = 1,
): Float32Array => {
  const surface = surfaces.get(tile)!;
  if (surface.normals) {
    if (strength === 1) return surface.normals;
    const src = surface.normals;
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i += 3) {
      const nx = src[i]! * strength;
      const ny = src[i + 1]! * strength;
      const nz = Math.max(0, src[i + 2]!);
      const len = Math.hypot(nx, ny, nz) || 1;
      out[i] = nx / len;
      out[i + 1] = ny / len;
      out[i + 2] = nz / len;
    }
    return out;
  }
  const n = surface.size;
  const h = surface.height;
  const scale = strength * n;
  const out = new Float32Array(n * n * 3);
  const last = n - 1;
  for (let y = 0; y < n; y += 1) {
    const rowU = (y === 0 ? last : y - 1) * n;
    const rowC = y * n;
    const rowD = (y === last ? 0 : y + 1) * n;
    let hUL = h[rowU + last]!;
    let hU = h[rowU]!;
    let hL = h[rowC + last]!;
    let hC = h[rowC]!;
    let hDL = h[rowD + last]!;
    let hD = h[rowD]!;
    for (let x = 0; x < n; x += 1) {
      const xR = x === last ? 0 : x + 1;
      const hUR = h[rowU + xR]!;
      const hR = h[rowC + xR]!;
      const hDR = h[rowD + xR]!;
      writeSobelNormal(out, rowC + x, hUL, hU, hUR, hL, hR, hDL, hD, hDR, scale);
      hUL = hU;
      hU = hUR;
      hL = hC;
      hC = hR;
      hDL = hD;
      hD = hDR;
    }
  }
  return out;
};
