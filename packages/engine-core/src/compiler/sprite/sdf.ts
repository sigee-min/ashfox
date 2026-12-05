import type { MirrorMode, Point, ShapeSpec, SpriteMask } from '../../project/sprite/contract';
import { evalBadgeSdf } from './sdfBadge';

export interface SdfSample {
  readonly dist: number;
  readonly spineT?: number;
  readonly spinePerp?: number;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

const rotateLocal = (
  px: number,
  py: number,
  cx: number,
  cy: number,
  deg: number,
): readonly [number, number] => {
  if (!deg) return [px - cx, py - cy];
  const rad = (-deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  return [dx * c - dy * s, dx * s + dy * c];
};

const sdRect = (
  px: number,
  py: number,
  s: Extract<ShapeSpec, { readonly kind: 'rect' }>,
): number => {
  const hx = s.width * 0.5;
  const hy = s.height * 0.5;
  const [lx, ly] = rotateLocal(px, py, s.x + hx, s.y + hy, s.rotation ?? 0);
  const ax = Math.abs(lx);
  const ay = Math.abs(ly);
  const r = Math.min(s.radius ?? 0, hx, hy);
  const dx = ax - hx + r;
  const dy = ay - hy + r;
  const boxD = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
  if (!s.chamfer || s.chamfer <= 0) return boxD;
  const c = Math.min(s.chamfer, hx, hy);
  const chamD = (ax + ay - (hx + hy - c)) * Math.SQRT1_2;
  return Math.max(boxD, chamD);
};

const sdEllipse = (
  px: number,
  py: number,
  s: Extract<ShapeSpec, { readonly kind: 'ellipse' }>,
): number => {
  const [lx, ly] = rotateLocal(px, py, s.cx, s.cy, s.rotation ?? 0);
  const k0 = Math.hypot(lx / s.rx, ly / s.ry);
  if (k0 < 1e-6) return -Math.min(s.rx, s.ry);
  const k1 = Math.hypot(lx / (s.rx * s.rx), ly / (s.ry * s.ry));
  return (k0 * (k0 - 1)) / Math.max(1e-8, k1);
};

const sdSegmentCapsule = (
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r1: number,
  r2 = r1,
): number => {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-8) return Math.hypot(px - x1, py - y1) - Math.max(r1, r2);
  const t = clamp01(((px - x1) * dx + (py - y1) * dy) / lenSq);
  const dist = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  return dist - (r1 + (r2 - r1) * t);
};

const sdPolygon = (px: number, py: number, pts: readonly Point[], radius = 0): number => {
  let minSq = 1e12;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]!;
    const [xj, yj] = pts[j]!;
    const dx = xj - xi;
    const dy = yj - yi;
    const denom = dx * dx + dy * dy;
    const t = denom > 1e-8 ? clamp01(((px - xi) * dx + (py - yi) * dy) / denom) : 0;
    const ex = px - (xi + t * dx);
    const ey = py - (yi + t * dy);
    const dSq = ex * ex + ey * ey;
    if (dSq < minSq) minSq = dSq;
    if (yi > py !== yj > py && px < (dx * (py - yi)) / (dy + 1e-9) + xi) {
      inside = !inside;
    }
  }
  return (inside ? -1 : 1) * Math.sqrt(minSq) - radius;
};

const bladeCurvePoint = (
  s: Extract<ShapeSpec, { readonly kind: 'blade' }>,
  t: number,
): readonly [number, number] => {
  const dx = s.x2 - s.x1;
  const dy = s.y2 - s.y1;
  const len = Math.max(1e-5, Math.hypot(dx, dy));
  const nx = -dy / len;
  const ny = dx / len;
  const mx = (s.x1 + s.x2) * 0.5 + nx * s.curve;
  const my = (s.y1 + s.y2) * 0.5 + ny * s.curve;
  const u = 1 - t;
  return [
    u * u * s.x1 + 2 * u * t * mx + t * t * s.x2,
    u * u * s.y1 + 2 * u * t * my + t * t * s.y2,
  ];
};

const sdBlade = (
  px: number,
  py: number,
  s: Extract<ShapeSpec, { readonly kind: 'blade' }>,
): SdfSample => {
  const steps = 12;
  let bestDistSq = 1e12;
  let bestT = 0;
  let bestPerp = 0;
  let prev = bladeCurvePoint(s, 0);
  for (let i = 1; i <= steps; i += 1) {
    const t1 = i / steps;
    const cur = bladeCurvePoint(s, t1);
    const sx = cur[0] - prev[0];
    const sy = cur[1] - prev[1];
    const segSq = sx * sx + sy * sy;
    const localT = segSq > 1e-8 ? clamp01(((px - prev[0]) * sx + (py - prev[1]) * sy) / segSq) : 0;
    const cx = prev[0] + localT * sx;
    const cy = prev[1] + localT * sy;
    const rx = px - cx;
    const ry = py - cy;
    const dSq = rx * rx + ry * ry;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestT = (i - 1 + localT) / steps;
      const cross = sx * ry - sy * rx;
      bestPerp = Math.sign(cross) * Math.sqrt(dSq);
    }
    prev = cur;
  }
  const halfW =
    0.5 * (s.base_width + (s.tip_width - s.base_width) * bestT) +
    s.belly * Math.sin(Math.PI * bestT);
  const rawD = Math.sqrt(bestDistSq);
  return {
    dist: rawD - Math.max(0.05, halfW),
    spineT: bestT,
    spinePerp: bestPerp,
  };
};

const sdArc = (px: number, py: number, s: Extract<ShapeSpec, { readonly kind: 'arc' }>): number => {
  const midDeg = (s.start_deg + s.end_deg) * 0.5;
  const halfSpan = Math.min(
    Math.PI,
    Math.max(1e-4, (Math.abs(s.end_deg - s.start_deg) * Math.PI) / 360),
  );
  const [lx, ly] = rotateLocal(px, py, s.cx, s.cy, midDeg);
  const ay = Math.abs(ly);
  const scx = Math.cos(halfSpan);
  const scy = Math.sin(halfSpan);
  const halfT = s.thickness * 0.5;
  if (scy * lx > scx * ay) {
    return Math.abs(Math.hypot(lx, ay) - s.radius) - halfT;
  }
  if (s.cap === 'round') {
    return Math.hypot(lx - s.radius * scx, ay - s.radius * scy) - halfT;
  }
  const radialD = Math.hypot(lx, ay) - s.radius;
  const endProj = (lx - s.radius * scx) * -scy + (ay - s.radius * scy) * scx;
  return Math.max(Math.abs(radialD) - halfT, endProj);
};

const sdStar = (
  px: number,
  py: number,
  s: Extract<ShapeSpec, { readonly kind: 'star' }>,
): number => {
  const [lx, ly] = rotateLocal(px, py, s.cx, s.cy, s.rotation);
  const an = Math.PI / s.points;
  const en = Math.PI / Math.max(2, s.points);
  let angle = Math.atan2(lx, -ly);
  if (angle < 0) angle += Math.PI * 2;
  const sector = ((angle % (2 * an)) + 2 * an) % (2 * an);
  const localA = Math.abs(sector - an);
  const r = Math.hypot(lx, ly);
  const px2 = r * Math.sin(localA);
  const py2 = r * Math.cos(localA);
  const ax = 0;
  const ay = s.outer_r;
  const bx = s.inner_r * Math.sin(en);
  const by = s.inner_r * Math.cos(en);
  const d = sdSegmentCapsule(px2, py2, ax, ay, bx, by, 0, 0);
  const cross = (bx - ax) * (py2 - ay) - (by - ay) * (px2 - ax);
  return (cross > 0 ? 1 : -1) * d - s.roundness;
};

const evalBezierPt = (pts: readonly Point[], t: number): Point => {
  const u = 1 - t;
  if (pts.length === 3) {
    const [p0, p1, p2] = pts as [Point, Point, Point];
    return [
      u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
      u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1],
    ];
  }
  const [p0, p1, p2, p3] = pts as [Point, Point, Point, Point];
  const u2 = u * u;
  const t2 = t * t;
  return [
    u2 * u * p0[0] + 3 * u2 * t * p1[0] + 3 * u * t2 * p2[0] + t2 * t * p3[0],
    u2 * u * p0[1] + 3 * u2 * t * p1[1] + 3 * u * t2 * p2[1] + t2 * t * p3[1],
  ];
};

const sdBezier = (
  px: number,
  py: number,
  s: Extract<ShapeSpec, { readonly kind: 'bezier' }>,
): number => {
  const rStart = s.thickness * 0.5;
  const rEnd = (s.end_thickness ?? s.thickness) * 0.5;
  const steps = 16;
  let best = 1e9;
  let prev = evalBezierPt(s.points, 0);
  for (let i = 1; i <= steps; i += 1) {
    const t0 = (i - 1) / steps;
    const t1 = i / steps;
    const cur = evalBezierPt(s.points, t1);
    const d = sdSegmentCapsule(
      px,
      py,
      prev[0],
      prev[1],
      cur[0],
      cur[1],
      rStart + (rEnd - rStart) * t0,
      rStart + (rEnd - rStart) * t1,
    );
    if (d < best) best = d;
    prev = cur;
  }
  return best;
};

const evalSingleShape = (shape: ShapeSpec, px: number, py: number): SdfSample => {
  if (shape.kind === 'rect') return { dist: sdRect(px, py, shape) };
  if (shape.kind === 'ellipse') return { dist: sdEllipse(px, py, shape) };
  if (shape.kind === 'capsule') {
    return {
      dist: sdSegmentCapsule(
        px,
        py,
        shape.x1,
        shape.y1,
        shape.x2,
        shape.y2,
        shape.radius,
        shape.r2,
      ),
    };
  }
  if (shape.kind === 'line') {
    return {
      dist: sdSegmentCapsule(px, py, shape.x1, shape.y1, shape.x2, shape.y2, shape.thickness * 0.5),
    };
  }
  if (shape.kind === 'polygon') return { dist: sdPolygon(px, py, shape.points, shape.radius) };
  if (shape.kind === 'blade') return sdBlade(px, py, shape);
  if (shape.kind === 'arc') return { dist: sdArc(px, py, shape) };
  if (shape.kind === 'ring') {
    return {
      dist:
        Math.abs(Math.hypot(px - shape.cx, py - shape.cy) - shape.radius) - shape.thickness * 0.5,
    };
  }
  if (shape.kind === 'star') return { dist: sdStar(px, py, shape) };
  if (shape.kind === 'bezier') return { dist: sdBezier(px, py, shape) };
  return {
    dist: evalBadgeSdf(
      shape.variant,
      px,
      py,
      shape.cx,
      shape.cy,
      shape.rx,
      shape.ry,
      shape.rotation,
      shape.text,
      shape.stroke,
    ),
  };
};

/** Evaluates analytical SDF with optional X/Y/XY canvas mirror symmetry. */
export const evalShapeSdf = (
  shape: ShapeSpec,
  px: number,
  py: number,
  width: number,
  height: number,
  mirror: MirrorMode,
): SdfSample => {
  const best = evalSingleShape(shape, px, py);
  if (mirror === 'none') return best;
  let out = best;
  const pick = (candidate: SdfSample) => {
    if (candidate.dist < out.dist) out = candidate;
  };
  if (mirror === 'x' || mirror === 'xy') pick(evalSingleShape(shape, width - px, py));
  if (mirror === 'y' || mirror === 'xy') pick(evalSingleShape(shape, px, height - py));
  if (mirror === 'xy') pick(evalSingleShape(shape, width - px, height - py));
  return out;
};

/** Evaluates a compound analytical SDF mask placed at `(atX, atY)` with `scale` and `mirror`. */
export const evalMaskSdf = (
  mask: SpriteMask,
  px: number,
  py: number,
  atX: number,
  atY: number,
  scale: number,
  mirror: MirrorMode,
): SdfSample => {
  const effectiveMirror = mirror === 'none' ? mask.mirror : mirror;
  const lx = (px - atX) / scale;
  const ly = (py - atY) / scale;
  let acc = 1e9;
  let bestSample: SdfSample = { dist: 1e9 };
  for (const entry of mask.shapes) {
    const sample = evalShapeSdf(entry.shape, lx, ly, mask.width, mask.height, effectiveMirror);
    const scaledDist = sample.dist * scale;
    if (entry.mode === 'subtract') {
      acc = Math.max(acc, -scaledDist);
    } else if (scaledDist < acc) {
      acc = scaledDist;
      bestSample = { ...sample, dist: acc };
    }
  }
  return { ...bestSample, dist: acc };
};
