import { clamp01 } from '@ashfox/internal-contracts';

export interface UvRemapRect {
  readonly u0: number;
  readonly v0: number;
  readonly uSpan: number;
  readonly vSpan: number;
}

const unit: UvRemapRect = { u0: 0, v0: 0, uSpan: 1, vSpan: 1 };

/** A repeating standalone face addresses the local tile. Demotion supplies
 * one face per tile, so fractional end segments retain their real edges. */
function appendFace(
  out: number[],
  uvs: ArrayLike<number>,
  start: number,
  end: number,
  rect: UvRemapRect,
): void {
  let u0 = Infinity,
    v0 = Infinity,
    u1 = -Infinity,
    v1 = -Infinity;
  for (let i = start; i < end; i += 2) {
    const u = uvs[i]!,
      v = uvs[i + 1]!;
    u0 = Math.min(u0, u);
    u1 = Math.max(u1, u);
    v0 = Math.min(v0, v);
    v1 = Math.max(v1, v);
  }
  const x = Math.floor(u0),
    y = Math.floor(v0);
  const left = rect.u0 + rect.uSpan * (u1 > x + 1 ? 0 : clamp01(u0 - x));
  const right = rect.u0 + rect.uSpan * clamp01(u1 - x);
  const top = rect.v0 + rect.vSpan * (v1 > y + 1 ? 0 : clamp01(v0 - y));
  const bottom = rect.v0 + rect.vSpan * clamp01(v1 - y);
  for (let i = start; i < end; i += 2) out.push(left, top, right, bottom);
}

/** Quad streams are face-local until welding. Only newly split faces need new bounds. */
export function appendQuadBounds(out: number[], uvs: ArrayLike<number>, start = 0): void {
  for (let i = start; i < uvs.length; i += 8) appendFace(out, uvs, i, i + 8, unit);
}

/** Prop meshes emit independent triangles and pairs of triangles sharing a diagonal. */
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
    appendFace(out, uvs, start * 2, next * 2, unit);
    start = next;
  }
  return out;
}
