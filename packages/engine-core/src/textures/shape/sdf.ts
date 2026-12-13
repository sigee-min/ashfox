import type { MirrorMode, Point, ShapeSpec, SpriteMask } from './contract';
import { prepareBadgeSdf } from './sdfBadge';
import {
  prepareRotation,
  sdPolygon,
  sdRoundedBox,
  SEGMENT_EPSILON_SQ,
  segmentProjectionT,
} from './sdfPrimitives';

export interface SdfSample {
  readonly dist: number;
  readonly spineT?: number;
  readonly spinePerp?: number;
}

type PreparedShapeEval = (px: number, py: number) => SdfSample;

const BLADE_STEPS = 12;
const BEZIER_STEPS = 16;

interface CapsuleSegment {
  readonly x1: number;
  readonly y1: number;
  readonly dx: number;
  readonly dy: number;
  readonly lenSq: number;
  readonly r1: number;
  readonly rDiff: number;
  readonly rMax: number;
}

interface BladeSegment {
  readonly x0: number;
  readonly y0: number;
  readonly sx: number;
  readonly sy: number;
  readonly lenSq: number;
}

const prepareCapsuleSegment = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r1: number,
  r2 = r1,
): CapsuleSegment => {
  const dx = x2 - x1;
  const dy = y2 - y1;
  return Object.freeze({
    x1,
    y1,
    dx,
    dy,
    lenSq: dx * dx + dy * dy,
    r1,
    rDiff: r2 - r1,
    rMax: Math.max(r1, r2),
  });
};

const evalCapsuleSegment = (px: number, py: number, s: CapsuleSegment): number => {
  if (s.lenSq <= SEGMENT_EPSILON_SQ) return Math.hypot(px - s.x1, py - s.y1) - s.rMax;
  const t = segmentProjectionT(px, py, s.x1, s.y1, s.dx, s.dy, s.lenSq);
  const dist = Math.hypot(px - (s.x1 + t * s.dx), py - (s.y1 + t * s.dy));
  return dist - (s.r1 + s.rDiff * t);
};

const prepareRect = (s: Extract<ShapeSpec, { readonly kind: 'rect' }>): PreparedShapeEval => {
  const hx = s.width * 0.5;
  const hy = s.height * 0.5;
  const cx = s.x + hx;
  const cy = s.y + hy;
  const r = Math.min(s.radius ?? 0, hx, hy);
  const hasChamfer = Boolean(s.chamfer && s.chamfer > 0);
  const chamferOffset = hx + hy - (hasChamfer ? Math.min(s.chamfer!, hx, hy) : 0);
  const rot = prepareRotation(s.rotation ?? 0);
  return (px, py) => {
    const dx = px - cx;
    const dy = py - cy;
    const lx = rot.rotated ? dx * rot.cos - dy * rot.sin : dx;
    const ly = rot.rotated ? dx * rot.sin + dy * rot.cos : dy;
    const boxD = sdRoundedBox(lx, ly, hx, hy, r);
    if (!hasChamfer) return { dist: boxD };
    const chamD = (Math.abs(lx) + Math.abs(ly) - chamferOffset) * Math.SQRT1_2;
    return { dist: Math.max(boxD, chamD) };
  };
};

const prepareEllipse = (s: Extract<ShapeSpec, { readonly kind: 'ellipse' }>): PreparedShapeEval => {
  const { cx, cy, rx, ry } = s;
  const rxSq = rx * rx;
  const rySq = ry * ry;
  const negMinR = -Math.min(rx, ry);
  const rot = prepareRotation(s.rotation ?? 0);
  return (px, py) => {
    const dx = px - cx;
    const dy = py - cy;
    const lx = rot.rotated ? dx * rot.cos - dy * rot.sin : dx;
    const ly = rot.rotated ? dx * rot.sin + dy * rot.cos : dy;
    const k0 = Math.hypot(lx / rx, ly / ry);
    if (k0 < 1e-6) return { dist: negMinR };
    const k1 = Math.hypot(lx / rxSq, ly / rySq);
    return { dist: (k0 * (k0 - 1)) / Math.max(1e-8, k1) };
  };
};

const prepareBlade = (s: Extract<ShapeSpec, { readonly kind: 'blade' }>): PreparedShapeEval => {
  const { x1, y1, x2, y2, curve, belly } = s;
  const baseWidth = s.base_width;
  const widthDiff = s.tip_width - baseWidth;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.max(1e-5, Math.hypot(dx, dy));
  const mx = (x1 + x2) * 0.5 + (-dy / len) * curve;
  const my = (y1 + y2) * 0.5 + (dx / len) * curve;
  const segments: BladeSegment[] = [];
  let px0 = x1;
  let py0 = y1;
  for (let i = 1; i <= BLADE_STEPS; i += 1) {
    const t = i / BLADE_STEPS;
    const u = 1 - t;
    const px1 = u * u * x1 + 2 * u * t * mx + t * t * x2;
    const py1 = u * u * y1 + 2 * u * t * my + t * t * y2;
    const sx = px1 - px0;
    const sy = py1 - py0;
    segments.push(Object.freeze({ x0: px0, y0: py0, sx, sy, lenSq: sx * sx + sy * sy }));
    px0 = px1;
    py0 = py1;
  }
  const frozenSegments = Object.freeze(segments);
  return (px, py) => {
    let bestDistSq = 1e12;
    let bestT = 0;
    let bestCross = 0;
    for (let i = 0; i < frozenSegments.length; i += 1) {
      const seg = frozenSegments[i]!;
      const localT = segmentProjectionT(px, py, seg.x0, seg.y0, seg.sx, seg.sy, seg.lenSq);
      const rx = px - (seg.x0 + localT * seg.sx);
      const ry = py - (seg.y0 + localT * seg.sy);
      const dSq = rx * rx + ry * ry;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestT = (i + localT) / BLADE_STEPS;
        bestCross = seg.sx * ry - seg.sy * rx;
      }
    }
    const rawD = Math.sqrt(bestDistSq);
    const halfW =
      0.5 * (baseWidth + widthDiff * bestT) + (belly !== 0 ? belly * Math.sin(Math.PI * bestT) : 0);
    return {
      dist: rawD - Math.max(0.05, halfW),
      spineT: bestT,
      spinePerp: Math.sign(bestCross) * rawD,
    };
  };
};

const prepareArc = (s: Extract<ShapeSpec, { readonly kind: 'arc' }>): PreparedShapeEval => {
  const { cx, cy, radius, cap } = s;
  const halfT = s.thickness * 0.5;
  const rot = prepareRotation((s.start_deg + s.end_deg) * 0.5);
  const halfSpan = Math.min(
    Math.PI,
    Math.max(1e-4, (Math.abs(s.end_deg - s.start_deg) * Math.PI) / 360),
  );
  const scx = Math.cos(halfSpan);
  const scy = Math.sin(halfSpan);
  const endX = radius * scx;
  const endY = radius * scy;
  return (px, py) => {
    const dx = px - cx;
    const dy = py - cy;
    const lx = rot.rotated ? dx * rot.cos - dy * rot.sin : dx;
    const ly = rot.rotated ? dx * rot.sin + dy * rot.cos : dy;
    const ay = Math.abs(ly);
    if (scy * lx > scx * ay) return { dist: Math.abs(Math.hypot(lx, ay) - radius) - halfT };
    if (cap === 'round') return { dist: Math.hypot(lx - endX, ay - endY) - halfT };
    const radialD = Math.hypot(lx, ay) - radius;
    const endProj = (lx - endX) * -scy + (ay - endY) * scx;
    return { dist: Math.max(Math.abs(radialD) - halfT, endProj) };
  };
};

const prepareStar = (s: Extract<ShapeSpec, { readonly kind: 'star' }>): PreparedShapeEval => {
  const { cx, cy, roundness } = s;
  const rot = prepareRotation(s.rotation);
  const an = Math.PI / s.points;
  const twoAn = 2 * an;
  const en = Math.PI / Math.max(2, s.points);
  const ay = s.outer_r;
  const bx = s.inner_r * Math.sin(en);
  const segDy = s.inner_r * Math.cos(en) - ay;
  const segLenSq = bx * bx + segDy * segDy;
  return (px, py) => {
    const dx = px - cx;
    const dy = py - cy;
    const lx = rot.rotated ? dx * rot.cos - dy * rot.sin : dx;
    const ly = rot.rotated ? dx * rot.sin + dy * rot.cos : dy;
    let angle = Math.atan2(lx, -ly);
    if (angle < 0) angle += Math.PI * 2;
    const sector = ((angle % twoAn) + twoAn) % twoAn;
    const localA = Math.abs(sector - an);
    const r = Math.hypot(lx, ly);
    const px2 = r * Math.sin(localA);
    const py2 = r * Math.cos(localA);
    const t = segmentProjectionT(px2, py2, 0, ay, bx, segDy, segLenSq);
    const ex = px2 - t * bx;
    const ey = py2 - (ay + t * segDy);
    const d = Math.sqrt(ex * ex + ey * ey);
    const cross = bx * (py2 - ay) - segDy * px2;
    return { dist: (cross > 0 ? 1 : -1) * d - roundness };
  };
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

const prepareBezier = (s: Extract<ShapeSpec, { readonly kind: 'bezier' }>): PreparedShapeEval => {
  const { points } = s;
  const rStart = s.thickness * 0.5;
  const rSpan = (s.end_thickness ?? s.thickness) * 0.5 - rStart;
  const segments: CapsuleSegment[] = [];
  let prev = evalBezierPt(points, 0);
  for (let i = 1; i <= BEZIER_STEPS; i += 1) {
    const t0 = (i - 1) / BEZIER_STEPS;
    const t1 = i / BEZIER_STEPS;
    const cur = evalBezierPt(points, t1);
    segments.push(
      prepareCapsuleSegment(
        prev[0],
        prev[1],
        cur[0],
        cur[1],
        rStart + rSpan * t0,
        rStart + rSpan * t1,
      ),
    );
    prev = cur;
  }
  const frozenSegments = Object.freeze(segments);
  return (px, py) => {
    let best = 1e9;
    for (let i = 0; i < frozenSegments.length; i += 1) {
      const d = evalCapsuleSegment(px, py, frozenSegments[i]!);
      if (d < best) best = d;
    }
    return { dist: best };
  };
};

const prepareCapsule = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r1: number,
  r2 = r1,
): PreparedShapeEval => {
  const seg = prepareCapsuleSegment(x1, y1, x2, y2, r1, r2);
  return (px, py) => ({ dist: evalCapsuleSegment(px, py, seg) });
};

const prepareShape = (shape: ShapeSpec): PreparedShapeEval => {
  switch (shape.kind) {
    case 'rect':
      return prepareRect(shape);
    case 'ellipse':
      return prepareEllipse(shape);
    case 'capsule':
      return prepareCapsule(shape.x1, shape.y1, shape.x2, shape.y2, shape.radius, shape.r2);
    case 'line':
      return prepareCapsule(shape.x1, shape.y1, shape.x2, shape.y2, shape.thickness * 0.5);
    case 'polygon': {
      const { points } = shape;
      const radius = shape.radius ?? 0;
      return (px, py) => ({ dist: sdPolygon(px, py, points, radius) });
    }
    case 'blade':
      return prepareBlade(shape);
    case 'arc':
      return prepareArc(shape);
    case 'ring': {
      const { cx, cy, radius } = shape;
      const halfT = shape.thickness * 0.5;
      return (px, py) => ({ dist: Math.abs(Math.hypot(px - cx, py - cy) - radius) - halfT });
    }
    case 'star':
      return prepareStar(shape);
    case 'bezier':
      return prepareBezier(shape);
    case 'badge': {
      const evalBadge = prepareBadgeSdf(
        shape.variant,
        shape.cx,
        shape.cy,
        shape.rx,
        shape.ry,
        shape.rotation,
        shape.text,
        shape.stroke,
      );
      return (px, py) => ({ dist: evalBadge(px, py) });
    }
  }
};

const PREPARED_SHAPES = new WeakMap<ShapeSpec, PreparedShapeEval>();

const isFrozenShape = (shape: ShapeSpec): boolean => {
  if (!Object.isFrozen(shape)) return false;
  if (shape.kind !== 'polygon' && shape.kind !== 'bezier') return true;
  const { points } = shape;
  return Object.isFrozen(points) && points.every((pt) => Object.isFrozen(pt));
};

const getPreparedShape = (shape: ShapeSpec): PreparedShapeEval => {
  const cached = PREPARED_SHAPES.get(shape);
  if (cached !== undefined) return cached;
  const prepared = prepareShape(shape);
  if (isFrozenShape(shape)) PREPARED_SHAPES.set(shape, prepared);
  return prepared;
};

const evalMirrored = (
  evalShape: PreparedShapeEval,
  px: number,
  py: number,
  width: number,
  height: number,
  mirror: MirrorMode,
): SdfSample => {
  let out = evalShape(px, py);
  if (mirror === 'none') return out;
  if (mirror === 'x' || mirror === 'xy') {
    const candidate = evalShape(width - px, py);
    if (candidate.dist < out.dist) out = candidate;
  }
  if (mirror === 'y' || mirror === 'xy') {
    const candidate = evalShape(px, height - py);
    if (candidate.dist < out.dist) out = candidate;
  }
  if (mirror === 'xy') {
    const candidate = evalShape(width - px, height - py);
    if (candidate.dist < out.dist) out = candidate;
  }
  return out;
};

/** Evaluates analytical SDF with optional X/Y/XY canvas mirror symmetry. */
export const evalShapeSdf = (
  shape: ShapeSpec,
  px: number,
  py: number,
  width: number,
  height: number,
  mirror: MirrorMode,
): SdfSample => evalMirrored(getPreparedShape(shape), px, py, width, height, mirror);

interface PreparedMaskEntry {
  readonly evalShape: PreparedShapeEval;
  readonly mode: 'add' | 'subtract';
}

/** A part occupies its declared local canvas, even when mirrored shapes overhang it. */
export const maskCanvasBounds = (mask: SpriteMask, x: number, y: number, scale: number) =>
  [x, y, x + mask.width * scale, y + mask.height * scale] as const;

/** Compose and intersect in local units before converting the distance to output pixels. */
export const prepareMaskSdf = (
  mask: SpriteMask,
  atX: number,
  atY: number,
  scale: number,
  mirror: MirrorMode,
): PreparedShapeEval => {
  const effectiveMirror = mirror === 'none' ? mask.mirror : mirror;
  const entries: readonly PreparedMaskEntry[] = mask.shapes.map((entry) =>
    Object.freeze({ evalShape: getPreparedShape(entry.shape), mode: entry.mode }),
  );
  const [, , maskW, maskH] = maskCanvasBounds(mask, 0, 0, 1);
  const hx = maskW * 0.5;
  const hy = maskH * 0.5;
  return (px, py) => {
    const lx = (px - atX) / scale;
    const ly = (py - atY) / scale;
    let acc = 1e9;
    let bestSample: SdfSample = { dist: 1e9 };
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const sample = evalMirrored(entry.evalShape, lx, ly, maskW, maskH, effectiveMirror);
      if (entry.mode === 'subtract') {
        if (-sample.dist > acc) {
          acc = -sample.dist;
          bestSample = { dist: acc };
        }
      } else if (sample.dist < acc) {
        acc = sample.dist;
        bestSample = sample;
      }
    }
    const canvas = sdRoundedBox(lx - hx, ly - hy, hx, hy);
    return { ...bestSample, dist: Math.max(acc, canvas) * scale };
  };
};

/** Sample a pre-computed canvas SDF field bilinearly at subpixel coordinate `(sx, sy)`. */
const sampleSdfField = (
  field: Float32Array,
  width: number,
  height: number,
  sx: number,
  sy: number,
): number => {
  const fx = Math.max(0, Math.min(width - 1.0001, sx - 0.5));
  const fy = Math.max(0, Math.min(height - 1.0001, sy - 0.5));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const a = field[y0 * width + x0]!;
  const b = field[y0 * width + x1]!;
  const c = field[y1 * width + x0]!;
  const d = field[y1 * width + x1]!;
  return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
};

export const withClipField = (
  evalSdf: (px: number, py: number) => SdfSample,
  width: number,
  height: number,
  clipField: Float32Array | null,
  inset: number,
): ((px: number, py: number) => SdfSample) => {
  if (!clipField) return evalSdf;
  return (px, py) => {
    const s = evalSdf(px, py);
    const cd = sampleSdfField(clipField, width, height, px, py) + inset;
    return cd > s.dist ? { ...s, dist: cd } : s;
  };
};
