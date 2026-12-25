import type { MirrorMode, Point, ShapeSpec, SpriteMask } from './contract';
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

// Sample whole cells at native resolution, including during subpixel coverage probes.
const preparePatch =
  ({ x, y, cells, index }: Extract<ShapeSpec, { kind: 'patch' }>): PreparedShapeEval =>
  (px, py) => {
    const cell = cells[Math.floor(py - y)]?.[Math.floor(px - x)];
    const filled = cell != null && (index === undefined || index === cell);
    return { dist: filled ? -0.5 : 0.5 };
  };

const BLADE_STEPS = 12;
const BEZIER_STEPS = 16;

const capsuleDist = (
  px: number,
  py: number,
  x1: number,
  y1: number,
  dx: number,
  dy: number,
  lenSq: number,
  r1: number,
  rDiff: number,
  rMax: number,
): number => {
  if (lenSq <= SEGMENT_EPSILON_SQ) return Math.hypot(px - x1, py - y1) - rMax;
  const t = segmentProjectionT(px, py, x1, y1, dx, dy, lenSq);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy)) - (r1 + rDiff * t);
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

const localPoint = (
  px: number,
  py: number,
  cx: number,
  cy: number,
  rot: ReturnType<typeof prepareRotation>,
): Point => {
  const dx = px - cx;
  const dy = py - cy;
  return rot.rotated ? [dx * rot.cos - dy * rot.sin, dx * rot.sin + dy * rot.cos] : [dx, dy];
};

const prepareBladeShape = (
  s: Extract<ShapeSpec, { readonly kind: 'blade' }>,
): PreparedShapeEval => {
  const { x1, y1, x2, y2, curve, belly, base_width: baseWidth } = s;
  const widthDiff = s.tip_width - baseWidth;
  const len = Math.max(1e-5, Math.hypot(x2 - x1, y2 - y1));
  const mx = (x1 + x2) * 0.5 + (-(y2 - y1) / len) * curve;
  const my = (y1 + y2) * 0.5 + ((x2 - x1) / len) * curve;
  const segs: { x0: number; y0: number; sx: number; sy: number; lenSq: number }[] = [];
  let [px0, py0] = [x1, y1];
  for (let i = 1; i <= BLADE_STEPS; i += 1) {
    const t = i / BLADE_STEPS;
    const u = 1 - t;
    const px1 = u * u * x1 + 2 * u * t * mx + t * t * x2;
    const py1 = u * u * y1 + 2 * u * t * my + t * t * y2;
    const sx = px1 - px0;
    const sy = py1 - py0;
    segs.push({ x0: px0, y0: py0, sx, sy, lenSq: sx * sx + sy * sy });
    px0 = px1;
    py0 = py1;
  }
  return (px, py) => {
    let bestDistSq = 1e12;
    let bestT = 0;
    let bestCross = 0;
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i]!;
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

const prepareBezierShape = (
  s: Extract<ShapeSpec, { readonly kind: 'bezier' }>,
): PreparedShapeEval => {
  const rStart = s.thickness * 0.5;
  const rSpan = (s.end_thickness ?? s.thickness) * 0.5 - rStart;
  const segs: {
    x1: number;
    y1: number;
    dx: number;
    dy: number;
    lenSq: number;
    r1: number;
    rDiff: number;
    rMax: number;
  }[] = [];
  let prev = evalBezierPt(s.points, 0);
  for (let i = 1; i <= BEZIER_STEPS; i += 1) {
    const t0 = (i - 1) / BEZIER_STEPS;
    const t1 = i / BEZIER_STEPS;
    const cur = evalBezierPt(s.points, t1);
    const dx = cur[0] - prev[0];
    const dy = cur[1] - prev[1];
    const r1 = rStart + rSpan * t0;
    const r2 = rStart + rSpan * t1;
    segs.push({
      x1: prev[0],
      y1: prev[1],
      dx,
      dy,
      lenSq: dx * dx + dy * dy,
      r1,
      rDiff: r2 - r1,
      rMax: Math.max(r1, r2),
    });
    prev = cur;
  }
  return (px, py) => {
    let best = 1e9;
    for (const seg of segs) {
      const d = capsuleDist(
        px,
        py,
        seg.x1,
        seg.y1,
        seg.dx,
        seg.dy,
        seg.lenSq,
        seg.r1,
        seg.rDiff,
        seg.rMax,
      );
      if (d < best) best = d;
    }
    return { dist: best };
  };
};

const prepareShape = (s: ShapeSpec): PreparedShapeEval => {
  switch (s.kind) {
    case 'rect': {
      const hx = s.width * 0.5;
      const hy = s.height * 0.5;
      const cx = s.x + hx;
      const cy = s.y + hy;
      const r = Math.min(s.radius ?? 0, hx, hy);
      const hasChamfer = Boolean(s.chamfer && s.chamfer > 0);
      const chamferOffset = hx + hy - (hasChamfer ? Math.min(s.chamfer!, hx, hy) : 0);
      const rot = prepareRotation(s.rotation ?? 0);
      return (px, py) => {
        const [lx, ly] = localPoint(px, py, cx, cy, rot);
        const boxD = sdRoundedBox(lx, ly, hx, hy, r);
        return hasChamfer
          ? { dist: Math.max(boxD, (Math.abs(lx) + Math.abs(ly) - chamferOffset) * Math.SQRT1_2) }
          : { dist: boxD };
      };
    }
    case 'ellipse': {
      const { cx, cy, rx, ry } = s;
      const rxSq = rx * rx;
      const rySq = ry * ry;
      const negMinR = -Math.min(rx, ry);
      const rot = prepareRotation(s.rotation ?? 0);
      return (px, py) => {
        const [lx, ly] = localPoint(px, py, cx, cy, rot);
        const k0 = Math.hypot(lx / rx, ly / ry);
        return k0 < 1e-6
          ? { dist: negMinR }
          : { dist: (k0 * (k0 - 1)) / Math.max(1e-8, Math.hypot(lx / rxSq, ly / rySq)) };
      };
    }
    case 'capsule':
    case 'line': {
      const { x1, y1, x2, y2 } = s;
      const r1 = s.kind === 'capsule' ? s.radius : s.thickness * 0.5;
      const r2 = s.kind === 'capsule' ? (s.r2 ?? r1) : r1;
      const dx = x2 - x1;
      const dy = y2 - y1;
      const lenSq = dx * dx + dy * dy;
      const rDiff = r2 - r1;
      const rMax = Math.max(r1, r2);
      return (px, py) => ({ dist: capsuleDist(px, py, x1, y1, dx, dy, lenSq, r1, rDiff, rMax) });
    }
    case 'polygon': {
      const { points, radius = 0 } = s;
      return (px, py) => ({ dist: sdPolygon(px, py, points, radius) });
    }
    case 'blade':
      return prepareBladeShape(s);
    case 'arc': {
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
        const [lx, ly] = localPoint(px, py, cx, cy, rot);
        const ay = Math.abs(ly);
        if (scy * lx > scx * ay) return { dist: Math.abs(Math.hypot(lx, ay) - radius) - halfT };
        if (cap === 'round') return { dist: Math.hypot(lx - endX, ay - endY) - halfT };
        return {
          dist: Math.max(
            Math.abs(Math.hypot(lx, ay) - radius) - halfT,
            (lx - endX) * -scy + (ay - endY) * scx,
          ),
        };
      };
    }
    case 'ring': {
      const { cx, cy, radius } = s;
      const halfT = s.thickness * 0.5;
      return (px, py) => ({ dist: Math.abs(Math.hypot(px - cx, py - cy) - radius) - halfT });
    }
    case 'star': {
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
        const [lx, ly] = localPoint(px, py, cx, cy, rot);
        let angle = Math.atan2(lx, -ly);
        if (angle < 0) angle += Math.PI * 2;
        const localA = Math.abs((((angle % twoAn) + twoAn) % twoAn) - an);
        const r = Math.hypot(lx, ly);
        const px2 = r * Math.sin(localA);
        const py2 = r * Math.cos(localA);
        const t = segmentProjectionT(px2, py2, 0, ay, bx, segDy, segLenSq);
        const d = Math.hypot(px2 - t * bx, py2 - (ay + t * segDy));
        return { dist: (bx * (py2 - ay) - segDy * px2 > 0 ? 1 : -1) * d - roundness };
      };
    }
    case 'bezier':
      return prepareBezierShape(s);
    case 'patch':
      return preparePatch(s);
  }
};

const PREPARED_SHAPES = new WeakMap<ShapeSpec, PreparedShapeEval>();

const getPreparedShape = (shape: ShapeSpec): PreparedShapeEval => {
  const cached = PREPARED_SHAPES.get(shape);
  if (cached !== undefined) return cached;
  const prepared = prepareShape(shape);
  const frozen =
    Object.isFrozen(shape) &&
    ((shape.kind !== 'polygon' && shape.kind !== 'bezier') ||
      (Object.isFrozen(shape.points) && shape.points.every((pt) => Object.isFrozen(pt))));
  if (frozen) PREPARED_SHAPES.set(shape, prepared);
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
  if (mirror === 'x' || mirror === 'xy') {
    const c = evalShape(width - px, py);
    if (c.dist < out.dist) out = c;
  }
  if (mirror === 'y' || mirror === 'xy') {
    const c = evalShape(px, height - py);
    if (c.dist < out.dist) out = c;
  }
  if (mirror === 'xy') {
    const c = evalShape(width - px, height - py);
    if (c.dist < out.dist) out = c;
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
  const entries = mask.shapes.map((entry) => ({
    evalShape: getPreparedShape(entry.shape),
    mode: entry.mode,
  }));
  const hx = mask.width * 0.5;
  const hy = mask.height * 0.5;
  return (px, py) => {
    const lx = (px - atX) / scale;
    const ly = (py - atY) / scale;
    let acc = 1e9;
    let bestSample: SdfSample = { dist: 1e9 };
    for (const entry of entries) {
      const sample = evalMirrored(
        entry.evalShape,
        lx,
        ly,
        mask.width,
        mask.height,
        effectiveMirror,
      );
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
    return { ...bestSample, dist: Math.max(acc, sdRoundedBox(lx - hx, ly - hy, hx, hy)) * scale };
  };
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
    const fx = Math.max(0, Math.min(width - 1.0001, px - 0.5));
    const fy = Math.max(0, Math.min(height - 1.0001, py - 0.5));
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = fx - x0;
    const ty = fy - y0;
    const x1 = Math.min(width - 1, x0 + 1);
    const y1 = Math.min(height - 1, y0 + 1);
    const a = clipField[y0 * width + x0]!;
    const b = clipField[y0 * width + x1]!;
    const c = clipField[y1 * width + x0]!;
    const d = clipField[y1 * width + x1]!;
    const cd = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty + inset;
    return cd > s.dist ? { ...s, dist: cd } : s;
  };
};
