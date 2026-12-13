import { clamp01 } from '@ashfox/internal-contracts';

export interface UvRemapRect {
  readonly u0: number;
  readonly v0: number;
  readonly uSpan: number;
  readonly vSpan: number;
}

export const packedU = (rect: UvRemapRect, u: number) => rect.u0 + u * rect.uSpan;
export const packedV = (rect: UvRemapRect, v: number) => rect.v0 + v * rect.vSpan;

function appendRect(
  out: number[],
  count: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
) {
  for (let i = 0; i < count; i++) out.push(left, top, right, bottom);
}

export function appendPackedBounds(
  out: number[],
  bounds: readonly number[],
  vertices: number,
  rect: UvRemapRect,
) {
  if (!bounds.length) return appendRect(out, vertices, 0, 0, 0, 0);
  for (let i = 0; i < bounds.length; i += 4) {
    if (bounds[i] === bounds[i + 2] || bounds[i + 1] === bounds[i + 3]) {
      appendRect(out, 1, 0, 0, 0, 0);
      continue;
    }
    appendRect(
      out,
      1,
      packedU(rect, bounds[i]!),
      packedV(rect, bounds[i + 1]!),
      packedU(rect, bounds[i + 2]!),
      packedV(rect, bounds[i + 3]!),
    );
  }
}

// Only axis-aligned UV rectangles can be protected by the shader's four limits.
// Check the perimeter before welding, while each polygon owns its vertices.
function isRectangle(uvs: ArrayLike<number>, start: number, end: number): boolean {
  if (end - start !== 8) return false;
  const u0 = uvs[start],
    v0 = uvs[start + 1],
    u2 = uvs[start + 4],
    v2 = uvs[start + 5];
  return (
    (u0 === uvs[start + 2] &&
      v2 === uvs[start + 3] &&
      u2 === uvs[start + 6] &&
      v0 === uvs[start + 7]) ||
    (u2 === uvs[start + 2] &&
      v0 === uvs[start + 3] &&
      u0 === uvs[start + 6] &&
      v2 === uvs[start + 7])
  );
}

/** A repeating standalone face addresses the local tile. Demotion supplies
 * one face per tile, so fractional end segments retain their real edges. */
function appendFace(out: number[], uvs: ArrayLike<number>, start: number, end: number): void {
  const count = (end - start) / 2;
  if (!isRectangle(uvs, start, end)) return appendRect(out, count, 0, 0, 0, 0);
  const u0 = Math.min(uvs[start]!, uvs[start + 4]!);
  const v0 = Math.min(uvs[start + 1]!, uvs[start + 5]!);
  const u1 = Math.max(uvs[start]!, uvs[start + 4]!);
  const v1 = Math.max(uvs[start + 1]!, uvs[start + 5]!);
  const x = Math.floor(u0),
    y = Math.floor(v0);
  const left = u1 > x + 1 ? 0 : clamp01(u0 - x);
  const right = clamp01(u1 - x);
  const top = v1 > y + 1 ? 0 : clamp01(v0 - y);
  const bottom = clamp01(v1 - y);
  appendRect(out, count, left, top, right, bottom);
}

/** Quad streams are face-local until welding. Only newly split faces need new bounds. */
export function appendQuadBounds(out: number[], uvs: ArrayLike<number>, start = 0): void {
  for (let i = start; i < uvs.length; i += 8) appendFace(out, uvs, i, i + 8);
}

/** Prop meshes emit independent polygon fans with contiguous vertex ranges. */
export function propFaceBounds(
  uvs: ArrayLike<number> | undefined,
  indices: ArrayLike<number>,
): number[] {
  const out: number[] = [];
  if (!uvs) return out;
  let start = 0;
  for (let i = 0; i < indices.length;) {
    const end = Math.max(indices[i]!, indices[i + 1]!, indices[i + 2]!) + 1;
    i += 3;
    let next = end;
    while (i < indices.length && Math.min(indices[i]!, indices[i + 1]!, indices[i + 2]!) < next) {
      next = Math.max(next, indices[i]! + 1, indices[i + 1]! + 1, indices[i + 2]! + 1);
      i += 3;
    }
    appendFace(out, uvs, start * 2, next * 2);
    start = next;
  }
  return out;
}
