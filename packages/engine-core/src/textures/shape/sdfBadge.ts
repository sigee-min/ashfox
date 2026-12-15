import { clamp01 } from '@ashfox/internal-contracts';
import {
  isStrokedBadge,
  type StrokedBadgeVariant,
  type BadgeGlyph,
  type BadgeVariant,
  type Point,
  type ShapeSpec,
} from './contract';
import {
  prepareRotation,
  sdPolygon,
  sdRoundedBox,
  sdSegment,
  segmentDistSq,
} from './sdfPrimitives';

const sdHeartN = (px: number, py: number): number => {
  const x = Math.abs(px);
  const y = 0.58 - py * 0.72;
  if (y + x > 1) return Math.hypot(x - 0.25, y - 0.75) - Math.SQRT2 * 0.25;
  const d1 = Math.hypot(x, y - 1);
  const d2 = Math.hypot(x - 0.5 * Math.max(x + y, 0), y - 0.5 * Math.max(x + y, 0));
  return Math.min(d1, d2) * Math.sign(x - y);
};

const sdShieldN = (px: number, py: number): number => {
  const x = Math.abs(px);
  if (py < -0.92) return Math.hypot(Math.max(0, x - 0.92), -0.92 - py);
  const topD = -0.92 - py;
  const t = clamp01((py + 0.92) / 1.88);
  const widthAtY = 0.92 * (1 - 0.14 * t - 0.86 * t * t * t);
  const sideD = (x - widthAtY) * 0.85;
  const tipD = py - 0.96;
  return Math.max(topD, Math.max(sideD, tipD));
};

const sdCrestN = (px: number, py: number): number => {
  const base = sdShieldN(px, py);
  const notchL = Math.hypot(Math.abs(px) - 0.95, py + 0.62) - 0.22;
  return Math.max(base, -notchL);
};

const sdHexN = (px: number, py: number): number => {
  const x = Math.abs(px);
  const y = Math.abs(py);
  const dot = 0.8660254 * x + 0.5 * y;
  return Math.max(dot, y) - 0.866;
};

const sdOctagonN = (px: number, py: number): number => {
  const x = Math.abs(px);
  const y = Math.abs(py);
  return Math.max(x, y, (x + y) * Math.SQRT1_2 * 0.92) - 0.88;
};

const sdDropN = (px: number, py: number): number => {
  const t = clamp01((py + 0.95) / 1.9);
  const r = 0.72 * Math.sin(t * Math.PI * 0.76);
  const cx = Math.abs(px) - r;
  return Math.max(cx, Math.abs(py) - 0.92) * 0.85;
};

const sdFlameN = (px: number, py: number): number => {
  const lean = 0.14 * Math.sin((py + 0.9) * 2.2);
  const main = sdDropN(px - lean, py);
  const lick = sdSegment(px, py, 0.25, 0.45, 0.55, -0.35) - 0.18;
  return Math.min(main, lick);
};

type Segment = readonly [number, number, number, number];

const GLYPH_SEGMENTS: Readonly<Record<BadgeGlyph, readonly Segment[]>> = {
  '0': [
    [-0.45, -0.75, 0.45, -0.75],
    [0.45, -0.75, 0.45, 0.75],
    [0.45, 0.75, -0.45, 0.75],
    [-0.45, 0.75, -0.45, -0.75],
    [-0.38, 0.6, 0.38, -0.6],
  ],
  '1': [
    [-0.25, -0.45, 0.12, -0.78],
    [0.12, -0.78, 0.12, 0.78],
    [-0.35, 0.78, 0.45, 0.78],
  ],
  '2': [
    [-0.45, -0.55, 0.0, -0.78],
    [0.0, -0.78, 0.45, -0.5],
    [0.45, -0.5, 0.45, -0.15],
    [0.45, -0.15, -0.45, 0.78],
    [-0.45, 0.78, 0.48, 0.78],
  ],
  '3': [
    [-0.45, -0.75, 0.42, -0.75],
    [0.42, -0.75, 0.42, -0.05],
    [-0.2, -0.02, 0.42, -0.05],
    [0.42, -0.05, 0.45, 0.75],
    [0.45, 0.75, -0.45, 0.75],
  ],
  '4': [
    [-0.42, -0.78, -0.42, 0.08],
    [-0.42, 0.08, 0.48, 0.08],
    [0.25, -0.78, 0.25, 0.78],
  ],
  '5': [
    [0.45, -0.75, -0.42, -0.75],
    [-0.42, -0.75, -0.42, -0.08],
    [-0.42, -0.08, 0.35, -0.08],
    [0.35, -0.08, 0.45, 0.2],
    [0.45, 0.2, 0.45, 0.55],
    [0.45, 0.55, 0.15, 0.78],
    [0.15, 0.78, -0.45, 0.72],
  ],
  '6': [
    [0.35, -0.75, -0.35, -0.55],
    [-0.35, -0.55, -0.45, 0.65],
    [-0.45, 0.65, 0.42, 0.72],
    [0.42, 0.72, 0.45, 0.0],
    [0.45, 0.0, -0.42, 0.0],
  ],
  '7': [
    [-0.45, -0.75, 0.45, -0.75],
    [0.45, -0.75, -0.15, 0.78],
  ],
  '8': [
    [-0.42, -0.75, 0.42, -0.75],
    [0.42, -0.75, 0.42, 0.75],
    [0.42, 0.75, -0.42, 0.75],
    [-0.42, 0.75, -0.42, -0.75],
    [-0.42, -0.02, 0.42, -0.02],
  ],
  '9': [
    [0.45, 0.02, -0.42, 0.02],
    [-0.42, 0.02, -0.45, -0.72],
    [-0.45, -0.72, 0.45, -0.72],
    [0.45, -0.72, 0.45, 0.52],
    [0.45, 0.52, -0.25, 0.78],
  ],
  N: [
    [-0.45, 0.75, -0.45, -0.75],
    [-0.45, -0.75, 0.45, 0.75],
    [0.45, 0.75, 0.45, -0.75],
  ],
  '!': [
    [0, -0.78, 0, 0.22],
    [0, 0.65, 0, 0.75],
  ],
  '?': [
    [-0.35, -0.55, 0.0, -0.78],
    [0.0, -0.78, 0.4, -0.5],
    [0.4, -0.5, 0.0, -0.05],
    [0.0, -0.05, 0.0, 0.25],
    [0.0, 0.68, 0.0, 0.76],
  ],
  '+': [
    [-0.55, 0, 0.55, 0],
    [0, -0.55, 0, 0.55],
  ],
  X: [
    [-0.48, -0.68, 0.48, 0.68],
    [0.48, -0.68, -0.48, 0.68],
  ],
  '-': [[-0.52, 0, 0.52, 0]],
};

const CHEVRON_SEGMENTS: readonly Segment[] = [
  [-0.68, -0.42, 0, 0.42],
  [0, 0.42, 0.68, -0.42],
];

const strokeSegments = (variant: StrokedBadgeVariant, text?: BadgeGlyph): readonly Segment[] =>
  variant === 'glyph' ? GLYPH_SEGMENTS[text ?? '1'] : CHEVRON_SEGMENTS;

const normalizedStroke = (scale: number, stroke?: number): number =>
  (stroke ?? scale * 0.24) / Math.max(1e-4, scale);

const prepareStrokedBadge =
  (segments: readonly Segment[], strokeNorm: number) =>
  (px: number, py: number): number => {
    let minSq = Infinity;
    for (const [ax, ay, bx, by] of segments) {
      const dSq = segmentDistSq(px, py, ax, ay, bx, by);
      if (dSq < minSq) minSq = dSq;
    }
    return Math.sqrt(minSq) - strokeNorm;
  };

const CROWN_PTS: readonly Point[] = [
  [-0.9, 0.7],
  [-0.95, -0.45],
  [-0.45, 0.1],
  [0, -0.82],
  [0.45, 0.1],
  [0.95, -0.45],
  [0.9, 0.7],
];

const ARROW_PTS: readonly Point[] = [
  [-0.9, -0.26],
  [0.05, -0.26],
  [0.05, -0.75],
  [0.95, 0],
  [0.05, 0.75],
  [0.05, 0.26],
  [-0.9, 0.26],
];

const BOLT_PTS: readonly Point[] = [
  [0.18, -0.95],
  [-0.52, 0.08],
  [-0.02, 0.08],
  [-0.22, 0.95],
  [0.54, -0.12],
  [0.02, -0.12],
];

const sdFilledBadgeN = (
  variant: Exclude<BadgeVariant, StrokedBadgeVariant>,
  u: number,
  v: number,
): number => {
  if (variant === 'diamond') return (Math.abs(u) + Math.abs(v) - 0.95) * Math.SQRT1_2;
  if (variant === 'hex') return sdHexN(u, v);
  if (variant === 'octagon') return sdOctagonN(u, v);
  if (variant === 'shield') return sdShieldN(u, v);
  if (variant === 'crest') return sdCrestN(u, v);
  if (variant === 'heart') return sdHeartN(u, v);
  if (variant === 'drop') return sdDropN(u, v);
  if (variant === 'flame') return sdFlameN(u, v);
  if (variant === 'arrow') return sdPolygon(u, v, ARROW_PTS);
  if (variant === 'bolt') return sdPolygon(u, v, BOLT_PTS);
  if (variant === 'crown') return sdPolygon(u, v, CROWN_PTS);
  if (variant === 'cross') {
    return Math.min(sdRoundedBox(u, v, 0.88, 0.3, 0.08), sdRoundedBox(u, v, 0.3, 0.88, 0.08));
  }
  const d1 = Math.hypot(u + 0.62, v) - 1.12;
  const d2 = Math.hypot(u - 0.62, v) - 1.12;
  return Math.max(d1, d2);
};

const segmentHalfExtents = (segments: readonly Segment[]): Point => {
  let u = 0;
  let v = 0;
  for (const [ax, ay, bx, by] of segments) {
    u = Math.max(u, Math.abs(ax), Math.abs(bx));
    v = Math.max(v, Math.abs(ay), Math.abs(by));
  }
  return [u, v];
};

/** Encloses the badge SDF's coverage level set in world-space pixel units. */
export const badgeHalfExtents = (
  { variant, rx, ry, rotation, text, stroke }: Extract<ShapeSpec, { kind: 'badge' }>,
  coverageHalo: number,
): Point => {
  const scale = Math.min(rx, ry);
  const haloNorm = coverageHalo / scale;
  const stroked = isStrokedBadge(variant);
  const [u, v] = stroked ? segmentHalfExtents(strokeSegments(variant, text)) : [1, 1];
  // Filled badges fit the unit box. Outside it their approximate distances
  // grow by at least half the displacement along an exceeded axis.
  const pad = stroked ? normalizedStroke(scale, stroke) + haloNorm : 2 * haloNorm;
  const x = (u + pad) * rx;
  const y = (v + pad) * ry;
  if (rotation % 180 === 0) return [x, y];
  if (rotation % 90 === 0) return [y, x];
  // The scaled box fits a circle of this radius at every rotation.
  const radius = Math.hypot(x, y);
  return [radius, radius];
};

/** Prepares an analytical SDF evaluator (in pixel units) for any scalable vector badge or glyph. */
export const prepareBadgeSdf = (
  variant: BadgeVariant,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rotationDeg: number,
  text?: BadgeGlyph,
  stroke?: number,
): ((px: number, py: number) => number) => {
  const rot = prepareRotation(rotationDeg);
  const scale = Math.min(rx, ry);
  const evaluate = isStrokedBadge(variant)
    ? prepareStrokedBadge(strokeSegments(variant, text), normalizedStroke(scale, stroke))
    : (u: number, v: number) => sdFilledBadgeN(variant, u, v);
  return (px, py) => {
    const dx = px - cx;
    const dy = py - cy;
    const lx = rot.rotated ? dx * rot.cos - dy * rot.sin : dx;
    const ly = rot.rotated ? dx * rot.sin + dy * rot.cos : dy;
    return evaluate(lx / rx, ly / ry) * scale;
  };
};
