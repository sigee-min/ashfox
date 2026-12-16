import { hash2d } from '../../math/noise';
import { surfaceKernels } from '../../textures/surface/surfaceField';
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

type Sample = (x: number, y: number, base: string) => PatternSample;
export interface PreparedPattern {
  readonly spec: SpritePatternSpec;
  readonly w: number;
  readonly h: number;
  readonly wrap: boolean;
  readonly sample?: Sample;
}

type Pattern<K extends SpritePatternSpec['kind']> = Extract<SpritePatternSpec, { kind: K }>;
const layer = { octaves: 3, phase: 0, pattern: 'vertical', joint_depth: 0.5 } as const;
const stripeField = (p: Pattern<'stripe'>): Sample => {
  const field = surfaceKernels.stripes(
    { ...layer, scale: 1, phase: (p.offset - p.width / 2) / p.period - 0.5 },
    0,
    p.width / p.period,
  );
  return (x, y, base) => {
    const coord = p.axis === 'x' ? x : p.axis === 'y' ? y : p.axis === 'diag_pos' ? x + y : x - y;
    const active = field((coord + 0.5) / p.period, 0) > 0.5;
    return {
      active,
      material: active ? (p.to_material ?? base) : base,
      toneDelta: active && !p.to_material ? 0.8 : 0,
    };
  };
};
const blotchField = (p: Pattern<'blotch'>, w: number, h: number): Sample => {
  const field = surfaceKernels.fbm(
    { ...layer, scale: Math.max(1, Math.round(w / p.scale)) },
    p.seed,
    0,
  );
  return (x, y, base) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const active = value < p.density;
    return {
      active,
      material: active ? (p.to_material ?? base) : base,
      toneDelta: active ? (value - 0.5) * 1.4 : 0,
    };
  };
};
const cellField = (p: Pattern<'voronoi' | 'crack'>, w: number, h: number): Sample => {
  const scale = p.kind === 'voronoi' ? p.cells : Math.max(2, Math.round(Math.sqrt(p.count)));
  const width = p.kind === 'voronoi' ? p.edge_width : 1;
  const material = p.kind === 'voronoi' ? p.edge_material : p.crack_material;
  const field = surfaceKernels.cracks(
    { ...layer, scale, jitter: p.kind === 'voronoi' ? p.jitter : 0.85 },
    p.seed,
    (width * scale) / w,
  );
  return (x, y, base) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const edge = value < 0.5;
    return {
      active: edge || p.kind === 'voronoi',
      material: edge ? (material ?? base) : base,
      isMortar: edge,
      toneDelta: (value - 0.5) * 3,
    };
  };
};
const jointField = (p: Pattern<'plank' | 'brick'>, w: number, h: number): Sample => {
  const rows = h / p.height;
  const field =
    p.kind === 'plank'
      ? surfaceKernels.planks({ ...layer, scale: rows }, p.seed, p.joint / p.height)
      : surfaceKernels.bricks(
          { ...layer, scale: w / p.width, rows, stagger: p.stagger / p.width },
          p.seed,
          p.mortar / p.height,
        );
  return (x, y, base) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const isMortar = value < 0.34;
    return {
      active: true,
      material: isMortar ? (p.mortar_material ?? base) : base,
      isMortar,
      toneDelta: (value - 0.5) * 3,
    };
  };
};
const prepareField = (p: SpritePatternSpec, w: number, h: number): Sample | undefined => {
  switch (p.kind) {
    case 'stripe':
      return stripeField(p);
    case 'blotch':
      return blotchField(p, w, h);
    case 'voronoi':
    case 'crack':
      return cellField(p, w, h);
    case 'plank':
    case 'brick':
      return jointField(p, w, h);
  }
};
export const preparePattern = (
  spec: SpritePatternSpec,
  w: number,
  h: number,
  wrap: boolean,
): PreparedPattern => ({ spec, w, h, wrap, sample: prepareField(spec, w, h) });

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
  if (pattern.kind !== 'dither') return prepared.sample!(x, y, baseMaterial);
  const hit =
    pattern.mode === 'bayer'
      ? (BAYER_4X4[y & 3]![x & 3]! + 0.5) / 16 < pattern.density
      : hash2d(Math.floor(x / 2), Math.floor(y / 2), pattern.seed) < pattern.density;
  if (!hit) return { active: false, material: baseMaterial, toneDelta: 0 };
  return pattern.to_material
    ? { active: true, material: pattern.to_material, toneDelta: 0 }
    : { active: true, material: baseMaterial, toneDelta: -0.8 };
};
