import { clamp01 } from '@ashfox/internal-contracts';
import type { RecordEntry } from '../../project/stdlib/records';

export type LeafShapeKind = RecordEntry<'leaf_cluster'>['value']['shape'];

interface BladeSample {
  inside: boolean;
  edge: number;
  cross: number;
  along: number;
  vein: number;
}

const writeMiss = (out: BladeSample): BladeSample => {
  out.inside = false;
  return out;
};

const writeAxial = (
  out: BladeSample,
  u: number,
  v: number,
  halfWidth: number,
  veinScale: number,
): BladeSample => {
  if (u < 0 || u > 1 || halfWidth <= 0.01) return writeMiss(out);
  const av = v < 0 ? -v : v;
  if (av > halfWidth) return writeMiss(out);
  const midrib = Math.exp(-av * av * 160) * 0.72;
  const edgeRaw = 1 - av / halfWidth;
  out.inside = true;
  out.edge = edgeRaw < 0 ? 0 : edgeRaw > 1 ? 1 : edgeRaw;
  out.cross = v / halfWidth;
  out.along = u;
  out.vein = midrib + Math.sin((u * 7.5 - av * 3.2) * Math.PI) * 0.24 * (1 - midrib) * veinScale;
  return out;
};

const writePolar = (out: BladeSample, u: number, v: number, isBlossom: boolean): BladeSample => {
  const cx = u - 0.5;
  const cy = v * 0.5;
  const r = Math.hypot(cx, cy) * 2;
  if (r > 1) return writeMiss(out);
  const theta = Math.atan2(cy, cx);
  const c5 = Math.cos(theta * 5);
  const limit = isBlossom
    ? 0.36 + 0.62 * Math.pow(0.5 + 0.5 * c5, 0.62) - Math.pow(c5 > 0 ? c5 : 0, 10) * 0.16
    : 0.46 + 0.52 * Math.pow(0.5 + 0.5 * Math.cos(theta * 5 - Math.PI * 0.5), 1.65);
  if (r > limit || limit <= 0.02) return writeMiss(out);
  const edgeRaw = (limit - r) / limit;
  const edge = edgeRaw < 0 ? 0 : edgeRaw > 1 ? 1 : edgeRaw;
  const absCy2 = Math.abs(cy) * 2;
  out.inside = true;
  out.edge = edge;
  out.cross = (absCy2 > 1 ? 1 : absCy2) * Math.sign(cy);
  out.along = u;
  out.vein = c5 * 0.45 * (1 - edge * 0.5);
  return out;
};

const writeNeedle = (out: BladeSample, u: number, v: number, density: number): BladeSample => {
  const av = v < 0 ? -v : v;
  if (u < 0 || u > 1 || av > 1) return writeMiss(out);
  const stem = av < 0.1 && u < 0.92;
  const env = Math.sin(Math.pow(u, 0.58) * Math.PI) * 0.94 + 0.06;
  if (av > env) return writeMiss(out);
  const splay = u * 16.5 - av * 3.6;
  const tooth = Math.abs(splay - Math.round(splay));
  const nw = density + (1 - av / (env > 0.12 ? env : 0.12)) * 0.14;
  if (!stem && tooth > nw) return writeMiss(out);
  const edgeRaw = stem ? 1 : 1 - tooth / (nw > 0.05 ? nw : 0.05);
  out.inside = true;
  out.edge = edgeRaw < 0 ? 0 : edgeRaw > 1 ? 1 : edgeRaw;
  out.cross = Math.sign(v) * (av / (env > 0.12 ? env : 0.12));
  out.along = u;
  out.vein = stem ? 0.85 : 0.32;
  return out;
};

const writeFrond = (
  out: BladeSample,
  u: number,
  v: number,
  freq: number,
  wr: number,
): BladeSample => {
  const av = v < 0 ? -v : v;
  if (u < 0 || u > 1 || av > 1) return writeMiss(out);
  const env = Math.sin(Math.pow(u, 0.68) * Math.PI);
  if (av < 0.065 && u < 0.95) {
    out.inside = true;
    out.edge = 0.9;
    out.cross = v / 0.065;
    out.along = u;
    out.vein = 0.72;
    return out;
  }
  if (av > env) return writeMiss(out);
  const local = u * freq - av * 1.65;
  const d = Math.abs(local - Math.round(local));
  if (d > wr) return writeMiss(out);
  out.inside = true;
  out.edge = clamp01(1 - d / wr) * clamp01(1 - av / (env > 0.06 ? env : 0.06));
  out.cross = Math.sign(v) * (av / (env > 0.1 ? env : 0.1));
  out.along = u;
  out.vein = 0.25;
  return out;
};

const writeFan = (out: BladeSample, u: number, v: number): BladeSample => {
  if (u < 0.06 || u > 1 || (u > 0.72 && u > 1 - Math.exp(-v * v * 26) * 0.26))
    return writeMiss(out);
  writeAxial(
    out,
    u,
    v,
    Math.min(1, u * 1.08) * Math.sin(Math.pow(u, 0.55) * Math.PI * 0.86 + 0.15),
    0.4,
  );
  if (out.inside) out.vein = Math.cos(Math.atan2(v, u > 0.05 ? u : 0.05) * 22) * 0.35;
  return out;
};

const SHARED_BLADE: BladeSample = { inside: false, edge: 0, cross: 0, along: 0, vein: 0 };

/** Evaluates botanical blade geometry in normalized blade-local coordinates `u in [0,1], v in [-1,1]`. */
export const sampleLeafBlade = (
  shape: LeafShapeKind,
  u: number,
  v: number,
  out: BladeSample = SHARED_BLADE,
): BladeSample => {
  switch (shape) {
    case 'lobed': {
      if (u < 0 || u > 1 || v < -1 || v > 1) return writeMiss(out);
      const env = Math.sin(Math.pow(u, 0.78) * Math.PI) * (0.68 + 0.44 * u);
      const lobe = 0.46 + 0.54 * Math.pow(0.5 + 0.5 * Math.sin(u * 6.4 * Math.PI - 0.85), 0.75);
      return writeAxial(out, u, v, Math.min(1, env * lobe), 1);
    }
    case 'ovate':
      if (u < 0 || u > 1 || v < -1 || v > 1) return writeMiss(out);
      return writeAxial(
        out,
        u,
        v,
        Math.min(
          1,
          Math.sin(Math.pow(u, 0.56) * Math.PI) *
            (1.06 - 0.34 * u) *
            (1 + 0.03 * Math.sin(u * 14 * Math.PI)),
        ),
        0.8,
      );
    case 'cordate':
      if (u < 0 || u > 1) return writeMiss(out);
      if (Math.abs(v) < (u < 0.18 ? 0.2 * (1 - u / 0.18) : 0)) return writeMiss(out);
      return writeAxial(out, u, v, Math.sin(Math.pow(u, 0.5) * Math.PI) * 1.04, 0.88);
    case 'lanceolate':
      if (u < 0 || u > 1) return writeMiss(out);
      return writeAxial(
        out,
        u,
        v - 0.16 * (u - 0.5) * (u - 0.5),
        Math.sin(Math.pow(u, 0.68) * Math.PI) * 0.78,
        0.65,
      );
    case 'vine':
      if (u < 0 || u > 1) return writeMiss(out);
      return writeAxial(
        out,
        u,
        v + 0.2 * Math.sin(u * Math.PI * 2),
        Math.sin(Math.pow(u, 0.64) * Math.PI) * 0.82,
        0.72,
      );
    case 'needle':
      return writeNeedle(out, u, v, 0.26);
    case 'scale':
      return writeNeedle(out, u, v * 1.15, 0.32);
    case 'frond':
      return writeFrond(out, u, v, 10.5, 0.3);
    case 'bipinnate':
      return writeFrond(out, u, v, 12.5, 0.24);
    case 'palmate':
      return writePolar(out, u, v, false);
    case 'blossom':
      return writePolar(out, u, v, true);
    case 'fan':
      return writeFan(out, u, v);
  }
};
