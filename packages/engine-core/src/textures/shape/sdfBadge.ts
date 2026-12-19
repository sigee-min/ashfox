import { clamp01 } from '@ashfox/internal-contracts';
import {
  isStrokedBadge,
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

type Segment = readonly [number, number, number, number];

const sdShieldN = (px: number, py: number): number => {
  const x = Math.abs(px);
  if (py < -0.92) return Math.hypot(Math.max(0, x - 0.92), -0.92 - py);
  const t = clamp01((py + 0.92) / 1.88);
  const widthAtY = 0.92 * (1 - 0.14 * t - 0.86 * t * t * t);
  return Math.max(-0.92 - py, (x - widthAtY) * 0.85, py - 0.96);
};

const sdDropN = (px: number, py: number): number =>
  Math.max(
    Math.abs(px) - 0.72 * Math.sin(clamp01((py + 0.95) / 1.9) * Math.PI * 0.76),
    Math.abs(py) - 0.92,
  ) * 0.85;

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

const normalizedStroke = (scale: number, stroke?: number): number =>
  (stroke ?? scale * 0.24) / Math.max(1e-4, scale);

/** Encloses the badge SDF's coverage level set in world-space pixel units. */
export const badgeHalfExtents = (
  { variant, rx, ry, rotation, text, stroke }: Extract<ShapeSpec, { kind: 'badge' }>,
  coverageHalo: number,
): Point => {
  const scale = Math.min(rx, ry);
  const haloNorm = coverageHalo / scale;
  const stroked = isStrokedBadge(variant);
  let u = 1;
  let v = 1;
  if (stroked) {
    u = 0;
    v = 0;
    for (const [ax, ay, bx, by] of variant === 'glyph'
      ? GLYPH_SEGMENTS[text ?? '1']
      : CHEVRON_SEGMENTS) {
      u = Math.max(u, Math.abs(ax), Math.abs(bx));
      v = Math.max(v, Math.abs(ay), Math.abs(by));
    }
  }
  // Filled badges fit the unit box. Outside it their approximate distances
  // grow by at least half the displacement along an exceeded axis.
  const pad = stroked ? normalizedStroke(scale, stroke) + haloNorm : 2 * haloNorm;
  const x = (u + pad) * rx;
  const y = (v + pad) * ry;
  if (rotation % 180 === 0) return [x, y];
  if (rotation % 90 === 0) return [y, x];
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
  const stroked = isStrokedBadge(variant);
  const segments = stroked
    ? variant === 'glyph'
      ? GLYPH_SEGMENTS[text ?? '1']
      : CHEVRON_SEGMENTS
    : [];
  const strokeNorm = stroked ? normalizedStroke(scale, stroke) : 0;
  return (px, py) => {
    const dx = px - cx;
    const dy = py - cy;
    const u = (rot.rotated ? dx * rot.cos - dy * rot.sin : dx) / rx;
    const v = (rot.rotated ? dx * rot.sin + dy * rot.cos : dy) / ry;
    if (stroked) {
      let minSq = Infinity;
      for (const [ax, ay, bx, by] of segments) {
        const dSq = segmentDistSq(u, v, ax, ay, bx, by);
        if (dSq < minSq) minSq = dSq;
      }
      return (Math.sqrt(minSq) - strokeNorm) * scale;
    }
    let d: number;
    switch (variant) {
      case 'diamond':
        d = (Math.abs(u) + Math.abs(v) - 0.95) * Math.SQRT1_2;
        break;
      case 'hex':
        d = Math.max(0.8660254 * Math.abs(u) + 0.5 * Math.abs(v), Math.abs(v)) - 0.866;
        break;
      case 'octagon': {
        const ax = Math.abs(u);
        const ay = Math.abs(v);
        d = Math.max(ax, ay, (ax + ay) * Math.SQRT1_2 * 0.92) - 0.88;
        break;
      }
      case 'shield':
        d = sdShieldN(u, v);
        break;
      case 'crest':
        d = Math.max(sdShieldN(u, v), -(Math.hypot(Math.abs(u) - 0.95, v + 0.62) - 0.22));
        break;
      case 'heart': {
        const hx = Math.abs(u);
        const hy = 0.58 - v * 0.72;
        if (hy + hx > 1) d = Math.hypot(hx - 0.25, hy - 0.75) - Math.SQRT2 * 0.25;
        else {
          const k = 0.5 * Math.max(hx + hy, 0);
          d = Math.min(Math.hypot(hx, hy - 1), Math.hypot(hx - k, hy - k)) * Math.sign(hx - hy);
        }
        break;
      }
      case 'drop':
        d = sdDropN(u, v);
        break;
      case 'flame':
        d = Math.min(
          sdDropN(u - 0.14 * Math.sin((v + 0.9) * 2.2), v),
          sdSegment(u, v, 0.25, 0.45, 0.55, -0.35) - 0.18,
        );
        break;
      case 'arrow':
        d = sdPolygon(u, v, ARROW_PTS);
        break;
      case 'bolt':
        d = sdPolygon(u, v, BOLT_PTS);
        break;
      case 'crown':
        d = sdPolygon(u, v, CROWN_PTS);
        break;
      case 'cross':
        d = Math.min(sdRoundedBox(u, v, 0.88, 0.3, 0.08), sdRoundedBox(u, v, 0.3, 0.88, 0.08));
        break;
      default:
        d = Math.max(Math.hypot(u + 0.62, v) - 1.12, Math.hypot(u - 0.62, v) - 1.12);
    }
    return d * scale;
  };
};
