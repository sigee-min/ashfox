import { clamp01 } from '@ashfox/internal-contracts';
import type { RecordEntry } from '../../project/stdlib/records';

export type LeafShapeKind = RecordEntry<'leaf_cluster'>['value']['shape'];

interface BladeSample {
  readonly inside: boolean;
  /** Signed-like interior distance in [0, 1] (0 at boundary, 1 at blade centerline/core). */
  readonly edge: number;
  /** Lateral coordinate across blade [-1, 1] for convex cupping normals. */
  readonly cross: number;
  /** Longitudinal coordinate [0, 1] from petiole base to apex tip. */
  readonly along: number;
  /** Vein/midrib relief perturbation in [-1, 1]. */
  readonly vein: number;
}

const MISS: BladeSample = {
  inside: false,
  edge: 0,
  cross: 0,
  along: 0,
  vein: 0,
};

const polarBlade = (
  u: number,
  v: number,
  radiusAtAngle: (theta: number) => number,
  veinFreq: number,
): BladeSample => {
  const cx = u - 0.5;
  const cy = v * 0.5;
  const r = Math.hypot(cx, cy) * 2;
  const theta = Math.atan2(cy, cx);
  const limit = radiusAtAngle(theta);
  if (r > limit || limit <= 0.02) return MISS;
  const edge = clamp01((limit - r) / limit);
  const vein = Math.cos(theta * veinFreq) * 0.45 * (1 - edge * 0.5);
  return {
    inside: true,
    edge,
    cross: clamp01(Math.abs(cy) * 2) * Math.sign(cy),
    along: u,
    vein,
  };
};

const axialBlade = (u: number, v: number, halfWidth: number, veinScale: number): BladeSample => {
  if (u < 0 || u > 1 || halfWidth <= 0.01) return MISS;
  const av = Math.abs(v);
  if (av > halfWidth) return MISS;
  const cross = v / halfWidth;
  const edge = clamp01(1 - av / halfWidth);
  const midrib = Math.exp(-av * av * 160) * 0.72;
  const lateral = Math.sin((u * 7.5 - av * 3.2) * Math.PI) * 0.24 * (1 - midrib) * veinScale;
  return { inside: true, edge, cross, along: u, vein: midrib + lateral };
};

/** Evaluates a slender conifer needle shoot with individual forward-angled needles along a stem. */
const evalNeedleSpray = (u: number, v: number, densityBias: number): BladeSample => {
  if (u < 0 || u > 1 || Math.abs(v) > 1) return MISS;
  const av = Math.abs(v);
  const stem = av < 0.1 && u < 0.92;
  const envelope = Math.sin(Math.pow(u, 0.58) * Math.PI) * 0.94 + 0.06;
  if (av > envelope) return MISS;
  const splay = u * 16.5 - av * 3.6;
  const tooth = Math.abs(splay - Math.round(splay));
  const needleWidth = densityBias + (1 - av / Math.max(0.12, envelope)) * 0.14;
  if (!stem && tooth > needleWidth) return MISS;
  const edge = stem ? 1 : clamp01(1 - tooth / Math.max(0.05, needleWidth));
  return {
    inside: true,
    edge,
    cross: Math.sign(v) * (av / Math.max(0.12, envelope)),
    along: u,
    vein: stem ? 0.85 : 0.32,
  };
};

const evalPinnate = (u: number, v: number, pairs: number, widthRatio: number): BladeSample => {
  if (u < 0 || u > 1 || Math.abs(v) > 1) return MISS;
  const av = Math.abs(v);
  const envelope = Math.sin(Math.pow(u, 0.68) * Math.PI);
  if (av < 0.065 && u < 0.95) {
    return { inside: true, edge: 0.9, cross: v / 0.065, along: u, vein: 0.72 };
  }
  if (av > envelope) return MISS;
  const local = u * pairs - av * 1.65;
  const d = Math.abs(local - Math.round(local));
  if (d > widthRatio) return MISS;
  const edge = clamp01(1 - d / widthRatio) * clamp01(1 - av / Math.max(0.06, envelope));
  return {
    inside: true,
    edge,
    cross: Math.sign(v) * (av / Math.max(0.1, envelope)),
    along: u,
    vein: 0.25,
  };
};

const evalFan = (u: number, v: number): BladeSample => {
  if (u < 0.06 || u > 1) return MISS;
  const halfW = Math.min(1, u * 1.08) * Math.sin(Math.pow(u, 0.55) * Math.PI * 0.86 + 0.15);
  const notch = u > 0.72 ? Math.exp(-v * v * 26) * 0.26 : 0;
  if (u > 1 - notch) return MISS;
  const base = axialBlade(u, v, halfW, 0.4);
  if (!base.inside) return MISS;
  const angle = Math.atan2(v, Math.max(0.05, u));
  return { ...base, vein: Math.cos(angle * 22) * 0.35 };
};

/** Evaluates botanical blade geometry in normalized blade-local coordinates `u in [0,1], v in [-1,1]`. */
export const sampleLeafBlade = (shape: LeafShapeKind, u: number, v: number): BladeSample => {
  switch (shape) {
    case 'lobed': {
      // Classic obovate rounded-lobed English oak silhouette (wider toward apex, deep sinuses).
      const env = Math.sin(Math.pow(clamp01(u), 0.78) * Math.PI) * (0.68 + 0.44 * u);
      const wave = 0.5 + 0.5 * Math.sin(u * 6.4 * Math.PI - 0.85);
      const lobe = 0.46 + 0.54 * Math.pow(wave, 0.75);
      return axialBlade(u, v, Math.min(1, env * lobe), 1);
    }
    case 'ovate': {
      // Clean pointed deltoid-ovate silhouette (distinct from lobed oak or palmate maple).
      const env = Math.sin(Math.pow(clamp01(u), 0.56) * Math.PI) * (1.06 - 0.34 * u);
      const serr = 1 + 0.03 * Math.sin(u * 14 * Math.PI);
      return axialBlade(u, v, Math.min(1, env * serr), 0.8);
    }
    case 'cordate': {
      const cleft = u < 0.18 ? 0.2 * (1 - u / 0.18) : 0;
      if (Math.abs(v) < cleft) return MISS;
      const env = Math.sin(Math.pow(clamp01(u), 0.5) * Math.PI) * 1.04;
      return axialBlade(u, v, env, 0.88);
    }
    case 'lanceolate': {
      const bend = v - 0.16 * (u - 0.5) * (u - 0.5);
      const env = Math.sin(Math.pow(clamp01(u), 0.68) * Math.PI) * 0.78;
      return axialBlade(u, bend, env, 0.65);
    }
    case 'needle':
      return evalNeedleSpray(u, v, 0.26);
    case 'scale':
      return evalNeedleSpray(u, v * 1.15, 0.32);
    case 'frond':
      return evalPinnate(u, v, 10.5, 0.3);
    case 'bipinnate':
      return evalPinnate(u, v, 12.5, 0.24);
    case 'palmate':
      return polarBlade(
        u,
        v,
        (t) => 0.46 + 0.52 * Math.pow(0.5 + 0.5 * Math.cos(t * 5 - Math.PI * 0.5), 1.65),
        5,
      );
    case 'blossom':
      return polarBlade(
        u,
        v,
        (t) => {
          const lobe = Math.pow(0.5 + 0.5 * Math.cos(t * 5), 0.62);
          const notch = Math.pow(Math.max(0, Math.cos(t * 5)), 10) * 0.16;
          return 0.36 + 0.62 * lobe - notch;
        },
        5,
      );
    case 'fan':
      return evalFan(u, v);
    case 'vine': {
      const wave = v + 0.2 * Math.sin(u * Math.PI * 2);
      const env = Math.sin(Math.pow(clamp01(u), 0.64) * Math.PI) * 0.82;
      return axialBlade(u, wave, env, 0.72);
    }
  }
};
