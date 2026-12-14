import { smoothstep01 } from '@ashfox/internal-contracts';
import type { SpritePatternSpec } from '../../project/sprite/contract';

export interface PatternSample {
  readonly active: boolean;
  readonly material: string;
  readonly toneDelta: number;
  readonly blend?: number;
  readonly isMortar?: boolean;
}

const wrapCoord = (v: number, size: number, wrap: boolean): number =>
  wrap && (v < 0 || v >= size) ? ((v % size) + size) % size : v;

const hash2d = (x: number, y: number, seed: number): number => {
  let v = (Math.imul(x, 0x45d9f3b) ^ Math.imul(y, 0x119de1f3) ^ Math.imul(seed, 0x27d4eb2d)) >>> 0;
  v ^= v >>> 16;
  v = Math.imul(v, 0x45d9f3b) >>> 0;
  v ^= v >>> 13;
  return ((v ^ (v >>> 16)) >>> 0) / 0xffffffff;
};

const toroidalNoise = (
  x: number,
  y: number,
  w: number,
  h: number,
  freqX: number,
  freqY: number,
  seed: number,
  wrap: boolean,
): number => {
  const fx = ((x + 0.5) / Math.max(1, w)) * freqX;
  const fy = ((y + 0.5) / Math.max(1, h)) * freqY;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = smoothstep01(fx - x0);
  const ty = smoothstep01(fy - y0);
  const x1 = wrap ? (x0 + 1) % freqX : x0 + 1;
  const y1 = wrap ? (y0 + 1) % freqY : y0 + 1;
  const wx0 = wrapCoord(x0, freqX, wrap);
  const wy0 = wrapCoord(y0, freqY, wrap);
  const a = hash2d(wx0, wy0, seed);
  const b = hash2d(x1, wy0, seed);
  const c = hash2d(wx0, y1, seed);
  const d = hash2d(x1, y1, seed);
  const top = a + (b - a) * tx;
  const bot = c + (d - c) * tx;
  return top + (bot - top) * ty;
};

const toroidalFbm = (
  x: number,
  y: number,
  w: number,
  h: number,
  freq: number,
  seed: number,
  wrap: boolean,
): number => {
  const n1 = toroidalNoise(x, y, w, h, freq, freq, seed, wrap);
  const n2 = toroidalNoise(x, y, w, h, freq * 2, freq * 2, seed + 137, wrap);
  return Math.max(0, Math.min(1, 0.5 + (0.68 * n1 + 0.32 * n2 - 0.5) * 1.85));
};

const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

const gradientProgress = (
  axis: 'x' | 'y' | 'radial',
  lx: number,
  ly: number,
  bw: number,
  bh: number,
  wrap: boolean,
): number => {
  if (wrap && axis !== 'radial') {
    const phase = axis === 'x' ? (lx + 0.5) / bw : (ly + 0.5) / bh;
    return 1 - Math.abs(2 * phase - 1);
  }
  if (axis === 'x') return lx / Math.max(1, bw - 1);
  if (axis === 'y') return ly / Math.max(1, bh - 1);
  return Math.min(
    1,
    Math.hypot(
      (lx - (bw - 1) / 2) / Math.max(1, bw / 2),
      (ly - (bh - 1) / 2) / Math.max(1, bh / 2),
    ),
  );
};

const gradientMaterialSample = (
  targetMat: string,
  dither: boolean,
  t: number,
  bayer: number,
  baseMaterial: string,
): PatternSample => {
  if (dither) {
    const pick = t > bayer;
    return { active: pick, material: pick ? targetMat : baseMaterial, toneDelta: 0 };
  }
  const blend = Math.max(0, Math.min(1, t));
  if (blend <= 0) return { active: false, material: baseMaterial, toneDelta: 0 };
  return { active: true, material: targetMat, toneDelta: 0, blend };
};

const GRADIENT_LIGHT_EDGE = 0.28;
const GRADIENT_DARK_EDGE = 0.72;

const ditheredTone = (t: number, bayer: number): number => {
  const u = (t - GRADIENT_LIGHT_EDGE) / (GRADIENT_DARK_EDGE - GRADIENT_LIGHT_EDGE);
  if (u < 0.5) return 1 - 2 * u > bayer ? 1 : 0;
  return 2 * u - 1 > bayer ? -1 : 0;
};

const evalGradient = (
  p: Extract<SpritePatternSpec, { kind: 'gradient' }>,
  x: number,
  y: number,
  t: number,
  baseMaterial: string,
): PatternSample => {
  const bayer = (BAYER_4X4[y & 3]![x & 3]! + 0.5) / 16;
  if (p.to_material) return gradientMaterialSample(p.to_material, p.dither, t, bayer, baseMaterial);
  const toneDelta = p.dither
    ? t < GRADIENT_LIGHT_EDGE
      ? 1
      : t > GRADIENT_DARK_EDGE
        ? -1
        : ditheredTone(t, bayer)
    : (0.5 - t) * 1.4;
  return { active: Math.abs(toneDelta) > 1e-4, material: baseMaterial, toneDelta };
};

const evalBlotch = (
  p: Extract<SpritePatternSpec, { kind: 'blotch' }>,
  x: number,
  y: number,
  w: number,
  h: number,
  wrap: boolean,
  baseMaterial: string,
): PatternSample => {
  const freq = Math.max(3, Math.round(Math.max(w, h) / Math.max(2, p.scale)));
  const n = toroidalFbm(x, y, w, h, freq, p.seed, wrap);
  if (p.density < 1 && n >= p.density)
    return { active: false, material: baseMaterial, toneDelta: 0 };
  const nShadow = toroidalFbm(x + 1, y + 1, w, h, freq, p.seed, wrap);
  const delta = nShadow - n > 0.06 ? 0.65 : n < p.density * 0.35 ? -0.65 : 0;
  return p.to_material
    ? { active: true, material: p.to_material, toneDelta: delta }
    : { active: true, material: baseMaterial, toneDelta: -0.7 };
};

const evalStripe = (
  p: Extract<SpritePatternSpec, { kind: 'stripe' }>,
  x: number,
  y: number,
  baseMaterial: string,
): PatternSample => {
  const coord = p.axis === 'x' ? x : p.axis === 'y' ? y : p.axis === 'diag_pos' ? x + y : x - y;
  const mod = (((coord + p.offset) % p.period) + p.period) % p.period;
  if (mod >= p.width) return { active: false, material: baseMaterial, toneDelta: 0 };
  return p.to_material
    ? { active: true, material: p.to_material, toneDelta: 0 }
    : { active: true, material: baseMaterial, toneDelta: 0.8 };
};

const evalBrick = (
  p: Extract<SpritePatternSpec, { kind: 'brick' }>,
  x: number,
  y: number,
  w: number,
  wrap: boolean,
  baseMaterial: string,
): PatternSample => {
  const row = Math.floor(y / p.height);
  const ry = y % p.height;
  const shiftedX = wrapCoord(x + (row % 2 === 1 ? p.stagger : 0), w, wrap);
  const col = Math.floor(shiftedX / p.width);
  const rx = shiftedX % p.width;
  if (ry < p.mortar || rx < p.mortar) {
    return {
      active: true,
      material: p.mortar_material ?? baseMaterial,
      toneDelta: -1.5,
      isMortar: true,
    };
  }
  const variation = hash2d(col, row, p.seed);
  const bevel = ry === p.mortar || rx === p.mortar ? 0.85 : ry === p.height - 1 ? -0.85 : 0;
  const delta = bevel + (variation < 0.25 ? -0.7 : variation > 0.78 ? 0.7 : 0);
  return { active: true, material: baseMaterial, toneDelta: Math.max(-2, Math.min(2, delta)) };
};

const plankBevelDelta = (ry: number, height: number, joint: number, endDist: number): number => {
  if (ry === joint) return 0.85;
  if (ry === height - 1 || endDist === joint) return -0.85;
  return 0;
};

const plankBodyDelta = (
  row: number,
  x: number,
  y: number,
  w: number,
  h: number,
  wrap: boolean,
  jointX: number,
  seed: number,
): number => {
  // The two sides of a single joint belong to the same plank on a tile.
  const plankTint = hash2d(row, wrap || x < jointX ? 1 : 2, seed + 53);
  const fiber = toroidalNoise(x, y, w, h, 3, Math.max(4, h), seed + row * 31, wrap);
  const fiberDelta = fiber < 0.34 ? -0.6 : fiber > 0.72 ? 0.6 : 0;
  const tintDelta = plankTint < 0.25 ? -0.6 : plankTint > 0.75 ? 0.6 : 0;
  return fiberDelta + tintDelta;
};

const evalPlank = (
  p: Extract<SpritePatternSpec, { kind: 'plank' }>,
  x: number,
  y: number,
  w: number,
  h: number,
  wrap: boolean,
  baseMaterial: string,
): PatternSample => {
  const row = Math.floor(y / p.height);
  const ry = y % p.height;
  const jointX = Math.floor((0.2 + 0.6 * hash2d(row, 17, p.seed)) * w);
  const rawDist = Math.abs(x - jointX);
  const endDist = wrap ? Math.min(rawDist, w - rawDist) : rawDist;
  if (ry < p.joint || endDist < p.joint) {
    return {
      active: true,
      material: p.mortar_material ?? baseMaterial,
      toneDelta: -1.5,
      isMortar: true,
    };
  }
  const bevel = plankBevelDelta(ry, p.height, p.joint, endDist);
  const body = bevel === 0 ? plankBodyDelta(row, x, y, w, h, wrap, jointX, p.seed) : 0;
  return {
    active: true,
    material: baseMaterial,
    toneDelta: Math.max(-2, Math.min(2, bevel + body)),
  };
};

interface VoronoiHit {
  readonly best: number;
  readonly second: number;
  readonly bestCell: number;
  readonly dx: number;
  readonly dy: number;
  readonly cellR: number;
}

const nearestVoronoiCell = (
  p: Extract<SpritePatternSpec, { kind: 'voronoi' }>,
  x: number,
  y: number,
  w: number,
  h: number,
  wrap: boolean,
): VoronoiHit => {
  const gridN = Math.max(2, Math.round(Math.sqrt(p.cells)));
  const cellW = w / gridN;
  const cellH = h / gridN;
  const gx = Math.floor(x / cellW);
  const gy = Math.floor(y / cellH);
  let best = 1e9;
  let second = 1e9;
  let bestCell = 0;
  let bestDx = 0;
  let bestDy = 0;
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const cx = wrap ? (((gx + dx) % gridN) + gridN) % gridN : gx + dx;
      const cy = wrap ? (((gy + dy) % gridN) + gridN) % gridN : gy + dy;
      const fx = (gx + dx + 0.5 + (hash2d(cx, cy, p.seed) - 0.5) * p.jitter) * cellW;
      const fy = (gy + dy + 0.5 + (hash2d(cx, cy, p.seed + 7919) - 0.5) * p.jitter) * cellH;
      const ox = x + 0.5 - fx;
      const oy = y + 0.5 - fy;
      const d = Math.hypot(ox, oy);
      if (d < best) {
        second = best;
        best = d;
        bestCell = cx * 37 + cy * 131;
        bestDx = ox;
        bestDy = oy;
      } else if (d < second) second = d;
    }
  }
  return { best, second, bestCell, dx: bestDx, dy: bestDy, cellR: (cellW + cellH) * 0.25 };
};

const voronoiBevelDelta = (edgeDist: number, lightAlign: number): number => {
  const high = edgeDist < 1.8 ? 0.1 : 0.48;
  const low = edgeDist < 1.8 ? -0.1 : -0.58;
  if (lightAlign > high) return 0.85;
  if (lightAlign < low) return -0.85;
  return 0;
};

const evalVoronoi = (
  p: Extract<SpritePatternSpec, { kind: 'voronoi' }>,
  x: number,
  y: number,
  w: number,
  h: number,
  wrap: boolean,
  baseMaterial: string,
): PatternSample => {
  const { best, second, bestCell, dx, dy, cellR } = nearestVoronoiCell(p, x, y, w, h, wrap);
  const mortarEdge = p.edge_width * 1.05;
  if (p.edge_width > 0 && second - best < mortarEdge) {
    return {
      active: true,
      material: p.edge_material ?? baseMaterial,
      toneDelta: -1.5,
      isMortar: true,
    };
  }
  const bevel = voronoiBevelDelta(second - best - mortarEdge, -(dx + dy) / Math.max(1, cellR));
  const tint = hash2d(bestCell, 3, p.seed);
  const stoneVar = tint < 0.28 ? -0.6 : tint > 0.74 ? 0.6 : 0;
  return {
    active: true,
    material: baseMaterial,
    toneDelta: Math.max(-2, Math.min(2, bevel + stoneVar)),
  };
};

const wrapDelta = (d: number, size: number, wrap: boolean): number => {
  if (!wrap) return d;
  if (d > size * 0.5) return d - size;
  if (d < -size * 0.5) return d + size;
  return d;
};

const CRACK_WOBBLE_AMP = 0.9;
const CRACK_HALF_WIDTH = 0.75;
const CRACK_AABB_PAD = CRACK_WOBBLE_AMP + CRACK_HALF_WIDTH + 1e-6;
const WRAP_OFFSETS = [-1, 0, 1] as const;
const SINGLE_OFFSET = [0] as const;

interface CrackSegment {
  readonly x1: number;
  readonly y1: number;
  readonly ux: number;
  readonly uy: number;
  readonly len: number;
  readonly phase: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/** Precomputed per-layer pattern state shared across all pixels of a layer. */
export interface PreparedPattern {
  readonly spec: SpritePatternSpec;
  readonly w: number;
  readonly h: number;
  readonly wrap: boolean;
  readonly crackSegments: readonly CrackSegment[] | undefined;
}

const pushCrackCopies = (
  out: CrackSegment[],
  base: Omit<CrackSegment, 'minX' | 'maxX' | 'minY' | 'maxY'>,
  rel: readonly [number, number, number, number],
  w: number,
  h: number,
  wrap: boolean,
): void => {
  const [minRx, maxRx, minRy, maxRy] = rel;
  const offsets = wrap ? WRAP_OFFSETS : SINGLE_OFFSET;
  for (const sy of offsets) {
    const [minY, maxY] = [base.y1 + sy * h + minRy, base.y1 + sy * h + maxRy];
    if (wrap && (maxY < 0 || minY > h)) continue;
    for (const sx of offsets) {
      const [minX, maxX] = [base.x1 + sx * w + minRx, base.x1 + sx * w + maxRx];
      if (wrap && (maxX < 0 || minX > w)) continue;
      out.push({ ...base, minX, maxX, minY, maxY });
    }
  }
};

const buildCrackSegments = (
  p: Extract<SpritePatternSpec, { kind: 'crack' }>,
  w: number,
  h: number,
  wrap: boolean,
): readonly CrackSegment[] => {
  const out: CrackSegment[] = [];
  const minDim = Math.min(w, h);
  for (let i = 0; i < p.count; i += 1) {
    const x1 = hash2d(i, 1, p.seed) * w;
    const y1 = hash2d(i, 2, p.seed) * h;
    const angle = hash2d(i, 3, p.seed) * Math.PI * 2;
    const len = (0.18 + hash2d(i, 4, p.seed) * 0.16) * minDim;
    const [ux, uy] = [Math.cos(angle), Math.sin(angle)];
    const [dx, dy] = [len * ux, len * uy];
    const [padX, padY] = [Math.abs(uy) * CRACK_AABB_PAD, Math.abs(ux) * CRACK_AABB_PAD];
    const rel = [
      Math.min(0, dx) - padX,
      Math.max(0, dx) + padX,
      Math.min(0, dy) - padY,
      Math.max(0, dy) + padY,
    ] as const;
    pushCrackCopies(out, { x1, y1, ux, uy, len, phase: i * 2.1 }, rel, w, h, wrap);
  }
  return out;
};

const evalCrack = (
  prepared: PreparedPattern,
  p: Extract<SpritePatternSpec, { kind: 'crack' }>,
  x: number,
  y: number,
  baseMaterial: string,
): PatternSample => {
  const { w, h, wrap, crackSegments: segments } = prepared;
  const [px, py] = [x + 0.5, y + 0.5];
  for (let i = 0; i < segments!.length; i += 1) {
    const seg = segments![i]!;
    if (px < seg.minX || px > seg.maxX || py < seg.minY || py > seg.maxY) continue;
    const rx = wrapDelta(px - seg.x1, w, wrap);
    const ry = wrapDelta(py - seg.y1, h, wrap);
    const along = rx * seg.ux + ry * seg.uy;
    if (along < 0 || along > seg.len) continue;
    const wobble =
      Math.sin((along / Math.max(1, seg.len)) * Math.PI * 2 + seg.phase) * CRACK_WOBBLE_AMP;
    if (Math.abs(-rx * seg.uy + ry * seg.ux - wobble) <= CRACK_HALF_WIDTH) {
      return { active: true, material: p.crack_material ?? baseMaterial, toneDelta: -0.9 };
    }
  }
  return { active: false, material: baseMaterial, toneDelta: 0 };
};

/** Precompute per-layer pattern geometry once before pixel iteration. */
export const preparePattern = (
  spec: SpritePatternSpec,
  w: number,
  h: number,
  wrap: boolean,
): PreparedPattern => ({
  spec,
  w,
  h,
  wrap,
  crackSegments: spec.kind === 'crack' ? buildCrackSegments(spec, w, h, wrap) : undefined,
});

/** Evaluate a prepared Sprite v3 2D procedural pattern at canvas pixel (x, y) and local bounds (lx, ly). */
export const evaluatePattern = (
  prepared: PreparedPattern,
  canvasX: number,
  canvasY: number,
  baseMaterial: string,
  lx: number,
  ly: number,
  bw: number,
  bh: number,
): PatternSample => {
  const { spec: pattern, w, h, wrap } = prepared;
  if (pattern.kind === 'solid') return { active: true, material: baseMaterial, toneDelta: 0 };
  const x = wrapCoord(canvasX, w, wrap);
  const y = wrapCoord(canvasY, h, wrap);
  if (pattern.kind === 'gradient') {
    const t = wrap
      ? gradientProgress(pattern.axis, x, y, w, h, true)
      : gradientProgress(pattern.axis, lx, ly, bw, bh, false);
    return evalGradient(pattern, x, y, t, baseMaterial);
  }
  if (pattern.kind === 'blotch') return evalBlotch(pattern, x, y, w, h, wrap, baseMaterial);
  if (pattern.kind === 'stripe') return evalStripe(pattern, x, y, baseMaterial);
  if (pattern.kind === 'brick') return evalBrick(pattern, x, y, w, wrap, baseMaterial);
  if (pattern.kind === 'plank') return evalPlank(pattern, x, y, w, h, wrap, baseMaterial);
  if (pattern.kind === 'voronoi') return evalVoronoi(pattern, x, y, w, h, wrap, baseMaterial);
  if (pattern.kind === 'crack') return evalCrack(prepared, pattern, x, y, baseMaterial);
  const hit =
    pattern.mode === 'bayer'
      ? (BAYER_4X4[y & 3]![x & 3]! + 0.5) / 16 < pattern.density
      : hash2d(Math.floor(x / 2), Math.floor(y / 2), pattern.seed) < pattern.density;
  if (!hit) return { active: false, material: baseMaterial, toneDelta: 0 };
  return pattern.to_material
    ? { active: true, material: pattern.to_material, toneDelta: 0 }
    : { active: true, material: baseMaterial, toneDelta: -0.8 };
};
