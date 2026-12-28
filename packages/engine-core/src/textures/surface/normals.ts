import { writeSobelNormal } from '../procedural/noise';
import type { ProceduralSurface } from '../procedural/contract';

/** Tangent-space normals (OpenGL +Y) from the procedural height field, Sobel at source resolution. */
export const tileSurfaceNormals = (surface: ProceduralSurface, strength = 1): Float32Array => {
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
      out[i + 2] = nx === 0 && ny === 0 ? 1 : nz / len;
    }
    return out;
  }
  const n = surface.size;
  const h = surface.height;
  const spacingM = 1 / n; // One tile spans one metre.
  const scale = strength / spacingM;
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
