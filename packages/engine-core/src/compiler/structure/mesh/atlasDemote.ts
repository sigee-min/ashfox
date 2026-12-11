import { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';

interface DemotableBatch {
  readonly positions: GrowableFloat64;
  readonly normals: GrowableFloat64;
  readonly uvs: GrowableFloat64;
  readonly colors: GrowableFloat64;
  readonly indices: GrowableUint32;
}

interface ReadableMeshBatch {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs: ArrayLike<number>;
  readonly colors: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

interface UvRemapRect {
  readonly u0: number;
  readonly v0: number;
  readonly uSpan: number;
  readonly vSpan: number;
}

export const createMeshBatchBuffers = (): DemotableBatch => ({
  positions: new GrowableFloat64(),
  normals: new GrowableFloat64(),
  uvs: new GrowableFloat64(),
  colors: new GrowableFloat64(),
  indices: new GrowableUint32(),
});

export const readableMeshBatch = (batch: DemotableBatch): ReadableMeshBatch => ({
  positions: batch.positions.subarray(),
  normals: batch.normals.subarray(),
  uvs: batch.uvs.subarray(),
  colors: batch.colors.subarray(),
  indices: batch.indices.subarray(),
});

export const finalizeMeshBatchBuffers = (batch: DemotableBatch) => ({
  positions: batch.positions.toArray(),
  normals: batch.normals.toArray(),
  uvs: batch.uvs.toArray(),
  colors: batch.colors.toArray(),
  indices: batch.indices.toArray(),
});

export const countMultiQuadSavings = (b: DemotableBatch): number => {
  let saved = 0;
  for (let i = 0; i < b.uvs.length; i += 8) {
    const mw = Math.max(1, Math.round(Math.abs(b.uvs.at(i + 2) - b.uvs.at(i))));
    const mh = Math.max(1, Math.round(Math.abs(b.uvs.at(i + 1) - b.uvs.at(i + 5))));
    saved += mw * mh - 1;
  }
  return saved;
};

const lerp3 = (a: number, b: number, c: number, d: number, s: number, t: number): number =>
  (a * (1 - s) + b * s) * t + (d * (1 - s) + c * s) * (1 - t);

const pushCornerAttr = (
  dst: GrowableFloat64,
  a: ArrayLike<number>,
  vp: number,
  s0: number,
  s1: number,
  t0: number,
  t1: number,
): void => {
  const pushSample = (s: number, t: number) =>
    dst.push3(
      lerp3(a[vp]!, a[vp + 3]!, a[vp + 6]!, a[vp + 9]!, s, t),
      lerp3(a[vp + 1]!, a[vp + 4]!, a[vp + 7]!, a[vp + 10]!, s, t),
      lerp3(a[vp + 2]!, a[vp + 5]!, a[vp + 8]!, a[vp + 11]!, s, t),
    );
  pushSample(s0, t1);
  pushSample(s1, t1);
  pushSample(s1, t0);
  pushSample(s0, t0);
};

const pushSubdividedGrid = (
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  vBase: number,
  idxStart: number,
  mw: number,
  mh: number,
  rect?: UvRemapRect,
): void => {
  const flipped = src.indices[idxStart]! !== vBase;
  const p = src.positions;
  const c = src.colors;
  const nx = src.normals[vBase * 3]!;
  const ny = src.normals[vBase * 3 + 1]!;
  const nz = src.normals[vBase * 3 + 2]!;
  const vp = vBase * 3;
  const u0 = rect ? rect.u0 : 0;
  const u1 = rect ? rect.u0 + rect.uSpan : 1;
  const v0 = rect ? rect.v0 : 0;
  const v1 = rect ? rect.v0 + rect.vSpan : 1;
  const cells = mw * mh;
  dst.positions.ensure(cells * 12);
  dst.normals.ensure(cells * 12);
  dst.colors.ensure(cells * 12);
  dst.uvs.ensure(cells * 8);
  dst.indices.ensure(cells * 6);
  for (let gy = 0; gy < mh; gy += 1) {
    const t0 = gy / mh;
    const t1 = (gy + 1) / mh;
    for (let gx = 0; gx < mw; gx += 1) {
      const s0 = gx / mw;
      const s1 = (gx + 1) / mw;
      const outBase = dst.positions.length / 3;
      pushCornerAttr(dst.positions, p, vp, s0, s1, t0, t1);
      for (let i = 0; i < 4; i += 1) dst.normals.push3(nx, ny, nz);
      pushCornerAttr(dst.colors, c, vp, s0, s1, t0, t1);
      dst.uvs.push2(u0, v1);
      dst.uvs.push2(u1, v1);
      dst.uvs.push2(u1, v0);
      dst.uvs.push2(u0, v0);
      dst.indices.pushQuadIndices(outBase, flipped);
    }
  }
};

const pushUnitDemotedQuad = (
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  q: number,
  u0: number,
  rect?: UvRemapRect,
): void => {
  const outBase = dst.positions.length / 3;
  const vBase = q * 4;
  const vp = vBase * 3;
  const flipped = src.indices[q * 6]! !== vBase;
  dst.positions.ensure(12);
  dst.normals.ensure(12);
  dst.colors.ensure(12);
  dst.uvs.ensure(8);
  for (let k = 0; k < 12; k += 1) {
    dst.positions.push(src.positions[vp + k]!);
    dst.normals.push(src.normals[vp + k]!);
    dst.colors.push(src.colors[vp + k]!);
  }
  const uMin = Math.min(src.uvs[u0]!, src.uvs[u0 + 2]!, src.uvs[u0 + 4]!, src.uvs[u0 + 6]!);
  const vMin = Math.min(src.uvs[u0 + 1]!, src.uvs[u0 + 3]!, src.uvs[u0 + 5]!, src.uvs[u0 + 7]!);
  for (let k = 0; k < 8; k += 2) {
    const u = src.uvs[u0 + k]! - uMin;
    const v = src.uvs[u0 + k + 1]! - vMin;
    if (rect) dst.uvs.push2(rect.u0 + u * rect.uSpan, rect.v0 + v * rect.vSpan);
    else dst.uvs.push2(u, v);
  }
  dst.indices.pushQuadIndices(outBase, flipped);
};

export const appendDemotedFullBatch = (
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  rect?: UvRemapRect,
): void => {
  const quadCount = src.indices.length / 6;
  for (let q = 0; q < quadCount; q += 1) {
    const u0 = q * 8;
    const mw = Math.max(1, Math.round(Math.abs(src.uvs[u0 + 2]! - src.uvs[u0]!)));
    const mh = Math.max(1, Math.round(Math.abs(src.uvs[u0 + 1]! - src.uvs[u0 + 5]!)));
    if (mw === 1 && mh === 1) pushUnitDemotedQuad(dst, src, q, u0, rect);
    else pushSubdividedGrid(dst, src, q * 4, q * 6, mw, mh, rect);
  }
};
