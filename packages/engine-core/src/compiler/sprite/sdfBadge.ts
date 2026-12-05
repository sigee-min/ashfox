import type { BadgeVariant } from '../../project/sprite/contract';

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

const sdSeg = (px: number, py: number, ax: number, ay: number, bx: number, by: number): number => {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay;
  const h = denom > 1e-8 ? clamp01((pax * bax + pay * bay) / denom) : 0;
  return Math.hypot(pax - bax * h, pay - bay * h);
};

const sdBoxN = (px: number, py: number, bx: number, by: number, r = 0): number => {
  const dx = Math.abs(px) - bx + r;
  const dy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
};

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

const sdPolygonN = (
  px: number,
  py: number,
  pts: readonly (readonly [number, number])[],
): number => {
  let minSq = 1e9;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]!;
    const [xj, yj] = pts[j]!;
    const d = sdSeg(px, py, xi, yi, xj, yj);
    if (d * d < minSq) minSq = d * d;
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi) {
      inside = !inside;
    }
  }
  return (inside ? -1 : 1) * Math.sqrt(minSq);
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
  const lick = sdSeg(px, py, 0.25, 0.45, 0.55, -0.35) - 0.18;
  return Math.min(main, lick);
};

const GLYPH_SEGMENTS: Readonly<
  Record<string, readonly (readonly [number, number, number, number])[]>
> = {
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

const sdGlyphN = (px: number, py: number, text: string, strokeNorm: number): number => {
  const segs = GLYPH_SEGMENTS[text] ?? GLYPH_SEGMENTS['!']!;
  let minD = 1e9;
  for (const [ax, ay, bx, by] of segs) {
    const d = sdSeg(px, py, ax, ay, bx, by);
    if (d < minD) minD = d;
  }
  return minD - strokeNorm;
};

const CROWN_PTS: readonly (readonly [number, number])[] = [
  [-0.9, 0.7],
  [-0.95, -0.45],
  [-0.45, 0.1],
  [0, -0.82],
  [0.45, 0.1],
  [0.95, -0.45],
  [0.9, 0.7],
];

const ARROW_PTS: readonly (readonly [number, number])[] = [
  [-0.9, -0.26],
  [0.05, -0.26],
  [0.05, -0.75],
  [0.95, 0],
  [0.05, 0.75],
  [0.05, 0.26],
  [-0.9, 0.26],
];

const BOLT_PTS: readonly (readonly [number, number])[] = [
  [0.18, -0.95],
  [-0.52, 0.08],
  [-0.02, 0.08],
  [-0.22, 0.95],
  [0.54, -0.12],
  [0.02, -0.12],
];

const evalBadgeNormalized = (
  variant: BadgeVariant,
  u: number,
  v: number,
  strokeNorm: number,
  text?: string,
): number => {
  if (variant === 'diamond') return (Math.abs(u) + Math.abs(v) - 0.95) * Math.SQRT1_2;
  if (variant === 'hex') return sdHexN(u, v);
  if (variant === 'octagon') return sdOctagonN(u, v);
  if (variant === 'shield') return sdShieldN(u, v);
  if (variant === 'crest') return sdCrestN(u, v);
  if (variant === 'heart') return sdHeartN(u, v);
  if (variant === 'drop') return sdDropN(u, v);
  if (variant === 'flame') return sdFlameN(u, v);
  if (variant === 'arrow') return sdPolygonN(u, v, ARROW_PTS);
  if (variant === 'bolt') return sdPolygonN(u, v, BOLT_PTS);
  if (variant === 'crown') return sdPolygonN(u, v, CROWN_PTS);
  if (variant === 'chevron') {
    return (
      Math.min(sdSeg(u, v, -0.68, -0.42, 0, 0.42), sdSeg(u, v, 0, 0.42, 0.68, -0.42)) - strokeNorm
    );
  }
  if (variant === 'cross') {
    return Math.min(sdBoxN(u, v, 0.88, 0.3, 0.08), sdBoxN(u, v, 0.3, 0.88, 0.08));
  }
  if (variant === 'leaf') {
    const d1 = Math.hypot(u + 0.62, v) - 1.12;
    const d2 = Math.hypot(u - 0.62, v) - 1.12;
    return Math.max(d1, d2);
  }
  return sdGlyphN(u, v, text ?? '1', strokeNorm);
};

/** Evaluates analytical SDF (in pixel units) for any scalable vector badge or glyph. */
export const evalBadgeSdf = (
  variant: BadgeVariant,
  px: number,
  py: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rotationDeg: number,
  text?: string,
  stroke?: number,
): number => {
  const dx = px - cx;
  const dy = py - cy;
  const rad = (-rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const lx = dx * cos - dy * sin;
  const ly = dx * sin + dy * cos;
  const scale = Math.min(rx, ry);
  const strokeNorm = (stroke ?? scale * 0.24) / Math.max(1e-4, scale);
  return evalBadgeNormalized(variant, lx / rx, ly / ry, strokeNorm, text) * scale;
};
