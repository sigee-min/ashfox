import { type AxisSplit, type QuadUvPlan } from './atlasSheet';
import { packedU, packedV } from './atlasTiles';
import { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';
import { clamp01 } from '@ashfox/internal-contracts';
import type { QuadOwner, UvRemapRect } from '../contract';

export interface MeshBatchBuffers<Float = ArrayLike<number>, Index = Float> {
  owners?: Record<number, QuadOwner>;
  readonly positions: Float;
  readonly normals: Float;
  readonly uvs: Float;
  readonly colors: Float;
  readonly indices: Index;
}

export type DemotableBatch = MeshBatchBuffers<GrowableFloat64, GrowableUint32>;

export type ReadableMeshBatch = MeshBatchBuffers;

/** Tolerance outside [0, 1] before UV tiling demotion splits or wraps a quad. */
export const DEMOTE_UV_EPS = 1e-4;

export const createMeshBatchBuffers = (): DemotableBatch => ({
  positions: new GrowableFloat64(),
  normals: new GrowableFloat64(),
  uvs: new GrowableFloat64(),
  colors: new GrowableFloat64(),
  indices: new GrowableUint32(),
});

export const readableMeshBatch = (batch: DemotableBatch): ReadableMeshBatch => ({
  owners: batch.owners,
  positions: batch.positions.subarray(),
  normals: batch.normals.subarray(),
  uvs: batch.uvs.subarray(),
  colors: batch.colors.subarray(),
  indices: batch.indices.subarray(),
});

export const finalizeMeshBatchBuffers = (batch: DemotableBatch, originY = 0) => {
  const positions = batch.positions.toArray();
  // Translate the owned array before publishing it, after all UV subdivision.
  if (originY !== 0) {
    for (let i = 1; i < positions.length; i += 3) positions[i] = positions[i]! + originY;
  }
  return {
    ...(batch.owners ? { owners: batch.owners } : {}),
    positions,
    normals: batch.normals.toArray(),
    uvs: batch.uvs.toArray(),
    colors: batch.colors.toArray(),
    indices: batch.indices.toArray(),
  };
};

const tileOfSingle = (lo: number, hi: number): number =>
  lo >= -DEMOTE_UV_EPS && hi <= 1 + DEMOTE_UV_EPS ? 0 : Math.floor(lo + DEMOTE_UV_EPS);

const splitUvAxis = (start: number, end: number): AxisSplit => {
  const delta = end - start;
  if (Math.abs(delta) <= 2 * DEMOTE_UV_EPS) {
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    return { count: 1, start, end, delta: 0, firstTile: tileOfSingle(lo, hi), step: 0 };
  }
  if (delta > 0) {
    const firstTile = Math.floor(start + DEMOTE_UV_EPS);
    const lastTile = Math.ceil(end - DEMOTE_UV_EPS) - 1;
    return { count: lastTile - firstTile + 1, start, end, delta, firstTile, step: 1 };
  }
  const firstTile = Math.ceil(start - DEMOTE_UV_EPS) - 1;
  const lastTile = Math.floor(end + DEMOTE_UV_EPS);
  return { count: firstTile - lastTile + 1, start, end, delta, firstTile, step: -1 };
};

const planQuadUv = (uvs: ArrayLike<number>, off: number): QuadUvPlan => {
  const u0 = uvs[off]!;
  const v0 = uvs[off + 1]!;
  const u1 = uvs[off + 2]!;
  const v1 = uvs[off + 3]!;
  const u3 = uvs[off + 6]!;
  const v3 = uvs[off + 7]!;
  const rotated = Math.abs(v1 - v0) + Math.abs(u3 - u0) > Math.abs(u1 - u0) + Math.abs(v3 - v0);
  return rotated
    ? { rotated: true, alpha: splitUvAxis(v0, v1), beta: splitUvAxis(u0, u3) }
    : { rotated: false, alpha: splitUvAxis(u0, u1), beta: splitUvAxis(v0, v3) };
};

const axisSegment = (
  axis: AxisSplit,
  i: number,
): readonly [p0: number, p1: number, local0: number, local1: number] => {
  const isFirst = i === 0;
  const isLast = i === axis.count - 1;
  const tile = axis.firstTile + i * axis.step;
  if (axis.step >= 0) {
    const p0 = isFirst ? 0 : (tile - axis.start) / axis.delta;
    const p1 = isLast ? 1 : (tile + 1 - axis.start) / axis.delta;
    const local0 = isFirst ? clamp01(axis.start - tile) : 0;
    const local1 = isLast ? clamp01(axis.end - tile) : 1;
    return [p0, p1, local0, local1];
  }
  const p0 = isFirst ? 0 : (tile + 1 - axis.start) / axis.delta;
  const p1 = isLast ? 1 : (tile - axis.start) / axis.delta;
  const local0 = isFirst ? clamp01(axis.start - tile) : 1;
  const local1 = isLast ? clamp01(axis.end - tile) : 0;
  return [p0, p1, local0, local1];
};

/** Counts extra quads saved by keeping repeating faces merged instead of demoting them. */
export const countMultiQuadSavings = (uvs: ArrayLike<number>): number => {
  let saved = 0;
  for (let i = 0; i < uvs.length; i += 8) {
    const plan = planQuadUv(uvs, i);
    saved += plan.alpha.count * plan.beta.count - 1;
  }
  return saved;
};

const bilerp = (v0: number, v1: number, v2: number, v3: number, a: number, b: number): number =>
  (v0 * (1 - a) + v1 * a) * (1 - b) + (v3 * (1 - a) + v2 * a) * b;

const pushCornerAttr = (
  dst: GrowableFloat64,
  attr: ArrayLike<number>,
  vp: number,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): void => {
  const pushSample = (a: number, b: number) =>
    dst.push3(
      bilerp(attr[vp]!, attr[vp + 3]!, attr[vp + 6]!, attr[vp + 9]!, a, b),
      bilerp(attr[vp + 1]!, attr[vp + 4]!, attr[vp + 7]!, attr[vp + 10]!, a, b),
      bilerp(attr[vp + 2]!, attr[vp + 5]!, attr[vp + 8]!, attr[vp + 11]!, a, b),
    );
  pushSample(a0, b0);
  pushSample(a1, b0);
  pushSample(a1, b1);
  pushSample(a0, b1);
};

const pushRemappedUv = (dst: GrowableFloat64, u: number, v: number, rect?: UvRemapRect): void => {
  if (rect) dst.push2(packedU(rect, u), packedV(rect, v));
  else dst.push2(u, v);
};

export const appendPackedBatch = (
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  rect?: UvRemapRect,
): void => {
  const base = dst.positions.length / 3;
  dst.positions.pushArray(src.positions);
  dst.normals.pushArray(src.normals);
  dst.colors.pushArray(src.colors);
  if (!rect) dst.uvs.pushArray(src.uvs);
  else {
    dst.uvs.ensure(src.uvs.length);
    for (let i = 0; i < src.uvs.length; i += 2)
      pushRemappedUv(dst.uvs, src.uvs[i]!, src.uvs[i + 1]!, rect);
  }
  for (const [q, id] of Object.entries(src.owners ?? {}))
    (dst.owners ??= {})[base / 4 + Number(q)] = id;
  dst.indices.pushOffset(src.indices, base);
};

const pushSubQuadUvs = (
  dst: GrowableFloat64,
  rotated: boolean,
  la0: number,
  la1: number,
  lb0: number,
  lb1: number,
  rect?: UvRemapRect,
): void => {
  if (rotated) {
    pushRemappedUv(dst, lb0, la0, rect);
    pushRemappedUv(dst, lb0, la1, rect);
    pushRemappedUv(dst, lb1, la1, rect);
    pushRemappedUv(dst, lb1, la0, rect);
    return;
  }
  pushRemappedUv(dst, la0, lb0, rect);
  pushRemappedUv(dst, la1, lb0, rect);
  pushRemappedUv(dst, la1, lb1, rect);
  pushRemappedUv(dst, la0, lb1, rect);
};

const pushSubdividedGrid = <T extends { readonly count: number }>(
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  vBase: number,
  idxStart: number,
  plan: QuadUvPlan<T>,
  segment: (axis: T, i: number) => ReturnType<typeof axisSegment>,
  rect?: UvRemapRect,
): void => {
  const i0 = src.indices[idxStart]! - vBase;
  const i1 = src.indices[idxStart + 1]! - vBase;
  const i2 = src.indices[idxStart + 2]! - vBase;
  const i3 = src.indices[idxStart + 3]! - vBase;
  const i4 = src.indices[idxStart + 4]! - vBase;
  const i5 = src.indices[idxStart + 5]! - vBase;
  const vp = vBase * 3;
  const nx = src.normals[vp]!;
  const ny = src.normals[vp + 1]!;
  const nz = src.normals[vp + 2]!;
  const cells = plan.alpha.count * plan.beta.count;
  dst.positions.ensure(cells * 12);
  dst.normals.ensure(cells * 12);
  dst.colors.ensure(cells * 12);
  dst.uvs.ensure(cells * 8);
  dst.indices.ensure(cells * 6);
  const owner = src.owners?.[idxStart / 6];
  if (owner)
    for (let i = 0; i < cells; i++) (dst.owners ??= {})[dst.indices.length / 6 + i] = owner;
  for (let ib = 0; ib < plan.beta.count; ib += 1) {
    const [b0, b1, lb0, lb1] = segment(plan.beta, ib);
    for (let ia = 0; ia < plan.alpha.count; ia += 1) {
      const [a0, a1, la0, la1] = segment(plan.alpha, ia);
      const outBase = dst.positions.length / 3;
      pushCornerAttr(dst.positions, src.positions, vp, a0, a1, b0, b1);
      for (let k = 0; k < 4; k += 1) dst.normals.push3(nx, ny, nz);
      pushCornerAttr(dst.colors, src.colors, vp, a0, a1, b0, b1);
      pushSubQuadUvs(dst.uvs, plan.rotated, la0, la1, lb0, lb1, rect);
      dst.indices.push6(
        outBase + i0,
        outBase + i1,
        outBase + i2,
        outBase + i3,
        outBase + i4,
        outBase + i5,
      );
    }
  }
};

const pushUnitDemotedQuad = (
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  q: number,
  uOff: number,
  rect?: UvRemapRect,
): void => {
  const outBase = dst.positions.length / 3;
  const vBase = q * 4;
  const idxStart = q * 6;
  const vp = vBase * 3;
  dst.positions.ensure(12);
  dst.normals.ensure(12);
  dst.colors.ensure(12);
  dst.uvs.ensure(8);
  for (let k = 0; k < 12; k += 1) {
    dst.positions.push(src.positions[vp + k]!);
    dst.normals.push(src.normals[vp + k]!);
    dst.colors.push(src.colors[vp + k]!);
  }
  const uMin = Math.min(src.uvs[uOff]!, src.uvs[uOff + 2]!, src.uvs[uOff + 4]!, src.uvs[uOff + 6]!);
  const uMax = Math.max(src.uvs[uOff]!, src.uvs[uOff + 2]!, src.uvs[uOff + 4]!, src.uvs[uOff + 6]!);
  const vMin = Math.min(
    src.uvs[uOff + 1]!,
    src.uvs[uOff + 3]!,
    src.uvs[uOff + 5]!,
    src.uvs[uOff + 7]!,
  );
  const vMax = Math.max(
    src.uvs[uOff + 1]!,
    src.uvs[uOff + 3]!,
    src.uvs[uOff + 5]!,
    src.uvs[uOff + 7]!,
  );
  const tileU = tileOfSingle(uMin, uMax);
  const tileV = tileOfSingle(vMin, vMax);
  for (let k = 0; k < 8; k += 2) {
    const u = clamp01(src.uvs[uOff + k]! - tileU);
    const v = clamp01(src.uvs[uOff + k + 1]! - tileV);
    pushRemappedUv(dst.uvs, u, v, rect);
  }
  const owner = src.owners?.[q];
  if (owner) (dst.owners ??= {})[dst.indices.length / 6] = owner;
  dst.indices.push6(
    outBase + src.indices[idxStart]! - vBase,
    outBase + src.indices[idxStart + 1]! - vBase,
    outBase + src.indices[idxStart + 2]! - vBase,
    outBase + src.indices[idxStart + 3]! - vBase,
    outBase + src.indices[idxStart + 4]! - vBase,
    outBase + src.indices[idxStart + 5]! - vBase,
  );
};

export const appendDemotedFullBatch = (
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  rect?: UvRemapRect,
  start = 0,
  end = src.indices.length / 6,
): void => {
  for (let q = start; q < end; q += 1) {
    const uOff = q * 8;
    const plan = planQuadUv(src.uvs, uOff);
    if (plan.alpha.count === 1 && plan.beta.count === 1) {
      pushUnitDemotedQuad(dst, src, q, uOff, rect);
    } else {
      pushSubdividedGrid(dst, src, q * 4, q * 6, plan, axisSegment, rect);
    }
  }
};

// Standalone repeat textures need separate quads only for partial end tiles.
// Keep absolute UVs so the sampler repeats across the single interior span.
function repeatAxis(start: number, end: number) {
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  const first = Math.ceil(lo);
  const last = Math.floor(hi);
  const cuts = [lo];
  if (first > lo && first < hi) cuts.push(first);
  if (last > cuts[cuts.length - 1]! && last < hi) cuts.push(last);
  cuts.push(hi);
  if (start > end) cuts.reverse();
  return { cuts, count: cuts.length - 1 };
}

function repeatSegment(
  { cuts, count }: ReturnType<typeof repeatAxis>,
  i: number,
): ReturnType<typeof axisSegment> {
  const start = cuts[0]!;
  const delta = cuts[count]! - start;
  const u = cuts[i]!;
  const v = cuts[i + 1]!;
  return [i === 0 ? 0 : (u - start) / delta, i === count - 1 ? 1 : (v - start) / delta, u, v];
}

function hasPartialRepeats(uvs: ArrayLike<number>): boolean {
  for (let i = 0; i < uvs.length; i += 8) {
    for (let j = i; j < i + 2; j++) {
      const start = uvs[j]!;
      const end = uvs[j + 4]!;
      if (Number.isInteger(start) && Number.isInteger(end)) continue;
      if (repeatAxis(start, end).count > 1) return true;
    }
  }
  return false;
}

export function splitRepeatEdges(src: ReadableMeshBatch) {
  if (!hasPartialRepeats(src.uvs)) return undefined;
  const dst = createMeshBatchBuffers();
  for (let q = 0; q < src.indices.length / 6; q++) {
    const { rotated, alpha, beta } = planQuadUv(src.uvs, q * 8);
    const plan = {
      rotated,
      alpha: repeatAxis(alpha.start, alpha.end),
      beta: repeatAxis(beta.start, beta.end),
    };
    pushSubdividedGrid(dst, src, q * 4, q * 6, plan, repeatSegment);
  }
  return finalizeMeshBatchBuffers(dst);
}
