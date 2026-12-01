import { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';

export interface DemotableBatch {
  readonly positions: GrowableFloat64;
  readonly normals: GrowableFloat64;
  readonly uvs: GrowableFloat64;
  readonly colors: GrowableFloat64;
  readonly indices: GrowableUint32;
}

export const createMeshBatchBuffers = (): DemotableBatch => ({
  positions: new GrowableFloat64(),
  normals: new GrowableFloat64(),
  uvs: new GrowableFloat64(),
  colors: new GrowableFloat64(),
  indices: new GrowableUint32(),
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
    const mw = Math.max(1, Math.round(Math.abs(b.uvs.at(i + 2) - b.uvs.at(i)) * 2));
    const mh = Math.max(1, Math.round(Math.abs(b.uvs.at(i + 1) - b.uvs.at(i + 5)) * 2));
    saved += mw * mh - 1;
  }
  return saved;
};

const lerp3 = (a: number, b: number, c: number, d: number, s: number, t: number): number =>
  (a * (1 - s) + b * s) * t + (d * (1 - s) + c * s) * (1 - t);

const pushCornerAttr = (
  dst: GrowableFloat64,
  a: GrowableFloat64,
  vp: number,
  s0: number,
  s1: number,
  t0: number,
  t1: number,
): void => {
  const pushSample = (s: number, t: number) =>
    dst.push3(
      lerp3(a.at(vp), a.at(vp + 3), a.at(vp + 6), a.at(vp + 9), s, t),
      lerp3(a.at(vp + 1), a.at(vp + 4), a.at(vp + 7), a.at(vp + 10), s, t),
      lerp3(a.at(vp + 2), a.at(vp + 5), a.at(vp + 8), a.at(vp + 11), s, t),
    );
  pushSample(s0, t1);
  pushSample(s1, t1);
  pushSample(s1, t0);
  pushSample(s0, t0);
};

const pushSubdividedGrid = (
  dst: DemotableBatch,
  src: DemotableBatch,
  vBase: number,
  idxStart: number,
  mw: number,
  mh: number,
): void => {
  const flipped = src.indices.at(idxStart) !== vBase;
  const p = src.positions;
  const c = src.colors;
  const nx = src.normals.at(vBase * 3);
  const ny = src.normals.at(vBase * 3 + 1);
  const nz = src.normals.at(vBase * 3 + 2);
  const vp = vBase * 3;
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
      dst.uvs.push2(0, 1);
      dst.uvs.push2(1, 1);
      dst.uvs.push2(1, 0);
      dst.uvs.push2(0, 0);
      dst.indices.pushQuadIndices(outBase, flipped);
    }
  }
};

export const appendDemotedFullBatch = (dst: DemotableBatch, src: DemotableBatch): void => {
  const quadCount = src.indices.length / 6;
  for (let q = 0; q < quadCount; q += 1) {
    const u0 = q * 8;
    const mw = Math.max(1, Math.round(Math.abs(src.uvs.at(u0 + 2) - src.uvs.at(u0)) * 2));
    const mh = Math.max(1, Math.round(Math.abs(src.uvs.at(u0 + 1) - src.uvs.at(u0 + 5)) * 2));
    if (mw === 1 && mh === 1) {
      const outBase = dst.positions.length / 3;
      const vBase = q * 4;
      const vp = vBase * 3;
      const flipped = src.indices.at(q * 6) !== vBase;
      for (let k = 0; k < 12; k += 1) {
        dst.positions.push(src.positions.at(vp + k));
        dst.normals.push(src.normals.at(vp + k));
        dst.colors.push(src.colors.at(vp + k));
      }
      const uMin = Math.min(
        src.uvs.at(u0),
        src.uvs.at(u0 + 2),
        src.uvs.at(u0 + 4),
        src.uvs.at(u0 + 6),
      );
      const vMin = Math.min(
        src.uvs.at(u0 + 1),
        src.uvs.at(u0 + 3),
        src.uvs.at(u0 + 5),
        src.uvs.at(u0 + 7),
      );
      for (let k = 0; k < 8; k += 2) {
        dst.uvs.push2((src.uvs.at(u0 + k) - uMin) * 2, (src.uvs.at(u0 + k + 1) - vMin) * 2);
      }
      dst.indices.pushQuadIndices(outBase, flipped);
    } else {
      pushSubdividedGrid(dst, src, q * 4, q * 6, mw, mh);
    }
  }
};
