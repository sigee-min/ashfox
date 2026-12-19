import { clamp01 } from '@ashfox/internal-contracts';
import type { RecordEntry } from '../../project/stdlib/records';

export type LeafShapeKind = RecordEntry<'leaf_cluster'>['value']['shape'];

interface BladeSample {
  readonly inside: boolean;
  readonly edge: number;
  readonly cross: number;
  readonly along: number;
  readonly vein: number;
}

const MISS: BladeSample = { inside: false, edge: 0, cross: 0, along: 0, vein: 0 };

const axialBlade = (u: number, v: number, halfWidth: number, veinScale: number): BladeSample => {
  if (u < 0 || u > 1 || halfWidth <= 0.01) return MISS;
  const av = Math.abs(v);
  if (av > halfWidth) return MISS;
  const midrib = Math.exp(-av * av * 160) * 0.72;
  return {
    inside: true,
    edge: clamp01(1 - av / halfWidth),
    cross: v / halfWidth,
    along: u,
    vein: midrib + Math.sin((u * 7.5 - av * 3.2) * Math.PI) * 0.24 * (1 - midrib) * veinScale,
  };
};

const polarBlade = (u: number, v: number, limitAt: (t: number) => number): BladeSample => {
  const cx = u - 0.5;
  const cy = v * 0.5;
  const r = Math.hypot(cx, cy) * 2;
  const theta = Math.atan2(cy, cx);
  const limit = limitAt(theta);
  if (r > limit || limit <= 0.02) return MISS;
  const edge = clamp01((limit - r) / limit);
  return {
    inside: true,
    edge,
    cross: clamp01(Math.abs(cy) * 2) * Math.sign(cy),
    along: u,
    vein: Math.cos(theta * 5) * 0.45 * (1 - edge * 0.5),
  };
};

const evalNeedle = (u: number, v: number, density: number): BladeSample => {
  const av = Math.abs(v);
  if (u < 0 || u > 1 || av > 1) return MISS;
  const stem = av < 0.1 && u < 0.92;
  const env = Math.sin(Math.pow(u, 0.58) * Math.PI) * 0.94 + 0.06;
  if (av > env) return MISS;
  const splay = u * 16.5 - av * 3.6;
  const tooth = Math.abs(splay - Math.round(splay));
  const nw = density + (1 - av / Math.max(0.12, env)) * 0.14;
  if (!stem && tooth > nw) return MISS;
  return {
    inside: true,
    edge: stem ? 1 : clamp01(1 - tooth / Math.max(0.05, nw)),
    cross: Math.sign(v) * (av / Math.max(0.12, env)),
    along: u,
    vein: stem ? 0.85 : 0.32,
  };
};

/** Evaluates botanical blade geometry in normalized blade-local coordinates `u in [0,1], v in [-1,1]`. */
export const sampleLeafBlade = (shape: LeafShapeKind, u: number, v: number): BladeSample => {
  switch (shape) {
    case 'lobed': {
      const env = Math.sin(Math.pow(clamp01(u), 0.78) * Math.PI) * (0.68 + 0.44 * u);
      const lobe = 0.46 + 0.54 * Math.pow(0.5 + 0.5 * Math.sin(u * 6.4 * Math.PI - 0.85), 0.75);
      return axialBlade(u, v, Math.min(1, env * lobe), 1);
    }
    case 'ovate':
      return axialBlade(
        u,
        v,
        Math.min(
          1,
          Math.sin(Math.pow(clamp01(u), 0.56) * Math.PI) *
            (1.06 - 0.34 * u) *
            (1 + 0.03 * Math.sin(u * 14 * Math.PI)),
        ),
        0.8,
      );
    case 'cordate':
      return Math.abs(v) < (u < 0.18 ? 0.2 * (1 - u / 0.18) : 0)
        ? MISS
        : axialBlade(u, v, Math.sin(Math.pow(clamp01(u), 0.5) * Math.PI) * 1.04, 0.88);
    case 'lanceolate':
      return axialBlade(
        u,
        v - 0.16 * (u - 0.5) * (u - 0.5),
        Math.sin(Math.pow(clamp01(u), 0.68) * Math.PI) * 0.78,
        0.65,
      );
    case 'vine':
      return axialBlade(
        u,
        v + 0.2 * Math.sin(u * Math.PI * 2),
        Math.sin(Math.pow(clamp01(u), 0.64) * Math.PI) * 0.82,
        0.72,
      );
    case 'needle':
      return evalNeedle(u, v, 0.26);
    case 'scale':
      return evalNeedle(u, v * 1.15, 0.32);
    case 'frond':
    case 'bipinnate': {
      const av = Math.abs(v);
      if (u < 0 || u > 1 || av > 1) return MISS;
      const env = Math.sin(Math.pow(u, 0.68) * Math.PI);
      if (av < 0.065 && u < 0.95)
        return { inside: true, edge: 0.9, cross: v / 0.065, along: u, vein: 0.72 };
      if (av > env) return MISS;
      const local = u * (shape === 'frond' ? 10.5 : 12.5) - av * 1.65;
      const d = Math.abs(local - Math.round(local));
      const wr = shape === 'frond' ? 0.3 : 0.24;
      if (d > wr) return MISS;
      return {
        inside: true,
        edge: clamp01(1 - d / wr) * clamp01(1 - av / Math.max(0.06, env)),
        cross: Math.sign(v) * (av / Math.max(0.1, env)),
        along: u,
        vein: 0.25,
      };
    }
    case 'palmate':
      return polarBlade(
        u,
        v,
        (t) => 0.46 + 0.52 * Math.pow(0.5 + 0.5 * Math.cos(t * 5 - Math.PI * 0.5), 1.65),
      );
    case 'blossom':
      return polarBlade(
        u,
        v,
        (t) =>
          0.36 +
          0.62 * Math.pow(0.5 + 0.5 * Math.cos(t * 5), 0.62) -
          Math.pow(Math.max(0, Math.cos(t * 5)), 10) * 0.16,
      );
    case 'fan': {
      if (u < 0.06 || u > 1 || (u > 0.72 && u > 1 - Math.exp(-v * v * 26) * 0.26)) return MISS;
      const base = axialBlade(
        u,
        v,
        Math.min(1, u * 1.08) * Math.sin(Math.pow(u, 0.55) * Math.PI * 0.86 + 0.15),
        0.4,
      );
      return base.inside
        ? { ...base, vein: Math.cos(Math.atan2(v, Math.max(0.05, u)) * 22) * 0.35 }
        : MISS;
    }
  }
};
