import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import type { GrainMode } from '../../model/telemetry';
import type { RecordEntry } from '../../project/stdlib/records';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import { srgbFromHex, toLinear } from '../colorSpace';
import type { LinearTriple } from '../procedural/contract';
import { fract, mixRgb, periodicFbm2, periodicVoronoi2 } from '../procedural/noise';
import { compileStructuredMaterial, sampleDenseGrass, type MaterialContext } from './materials';
import {
  bindMaterialProfile,
  c4Fbm2,
  clampDryReflectance,
  clampDryRoughness,
  classifyMaterialSymmetry,
  evalVoronoiGrid,
  getRampMeta,
  getVoronoiGrid,
  isDryNonmetal,
  microSignalHeightDelta,
  quantizeRgb,
  resolveCanonicalMaterialId,
  sampleMicroRelief,
  scaleRgb,
  type BoundMaterialProfile,
  type MaterialSample,
  type VoronoiOut,
} from './materials/shared';

type Recipe = RecordEntry<'surface_texture'>['value'];
type RawLayer = Recipe['layers'][number];
type Layer = Omit<RawLayer, 'bevel' | 'fracture_density' | 'nails'> &
  Partial<Pick<RawLayer, 'bevel' | 'fracture_density' | 'nails'>>;
type RecipeInput = Omit<Recipe, 'layers' | 'source' | 'maps'> & {
  readonly layers: readonly Layer[];
};
export type Texture = RecipeInput | RecordEntry<'leaf_cluster'>['value'];
type Field = (u: number, v: number) => number;
type KernelLayer = Pick<Layer, 'scale' | 'octaves' | 'phase' | 'pattern' | 'joint_depth'> & {
  jitter?: number;
  rows?: number;
  stagger?: number;
  lip?: number;
  amplitude?: number;
  border?: number;
  recess?: number;
  bevel?: number;
  fracture_density?: number;
  nails?: boolean;
};
type Kernel = (layer: KernelLayer, seed: number, width: number) => Field;

const wave = (phase: number) => 0.5 + 0.5 * Math.cos(phase * Math.PI * 2);
const edge = (x: number) => Math.abs(fract(x + 0.5) - 0.5);
const wrapIdx = (value: number, mod: number) => ((value % mod) + mod) % mod;
const joints2 = (x: number, y: number, widthX: number, widthY: number, depth: number) =>
  0.5 -
  depth *
    (1 -
      smoothstep(
        0,
        1,
        Math.min(edge(x) / Math.max(1e-4, widthX), edge(y) / Math.max(1e-4, widthY)),
      ));
const jointFaceMask = (x: number, y: number, widthX: number, widthY: number) =>
  smoothstep(0, 1, Math.min(edge(x) / Math.max(1e-4, widthX), edge(y) / Math.max(1e-4, widthY)));

const sampleTurfLeaflets = (
  u: number,
  v: number,
  cells: number,
  bladeWidthTile: number,
  phase: number,
  seed: number,
): number => {
  const gx = u * cells;
  const gy = v * cells;
  const cx0 = Math.floor(gx);
  const cy0 = Math.floor(gy);
  const widthFloor = Math.max(0.055, bladeWidthTile * cells * 0.42);
  let best = 0;
  for (let k = 0; k < 2; k += 1) {
    const ks = seed + k * 577;
    for (let oy = -1; oy <= 1; oy += 1) {
      const ry = cy0 + oy;
      const iy = wrapIdx(ry, cells);
      for (let ox = -1; ox <= 1; ox += 1) {
        const rx = cx0 + ox;
        const ix = wrapIdx(rx, cells);
        const px = rx + 0.5 + (hash2d(ix, iy, ks) - 0.5) * 0.88;
        const py = ry + 0.5 + (hash2d(ix, iy, ks + 19) - 0.5) * 0.88;
        const angle = (hash2d(ix, iy, ks + 37) + phase) * Math.PI * 2;
        const ca = Math.cos(angle);
        const sa = Math.sin(angle);
        const dx = gx - px;
        const dy = gy - py;
        const halfLen = 0.28 + 0.22 * hash2d(ix, iy, ks + 61);
        const along = dx * ca + dy * sa;
        if (Math.abs(along) > halfLen) continue;
        const t = along / halfLen;
        const curve = (hash2d(ix, iy, ks + 97) - 0.5) * 0.55;
        const perp = -dx * sa + dy * ca - curve * (t * t - 0.35) * halfLen;
        const halfW = widthFloor * (0.68 + 0.5 * hash2d(ix, iy, ks + 79));
        const wAt =
          halfW *
          smoothstep(-1.02, -0.35, t) *
          smoothstep(1.02, 0.18, t) *
          (1 - 0.22 * (t + 1) * 0.5);
        if (wAt <= 1e-4 || Math.abs(perp) >= wAt) continue;
        const lat = perp / wAt;
        const arch = Math.sqrt(Math.max(0, 1 - lat * lat));
        const prof = 0.35 + 0.65 * (t + 1) * 0.5;
        const peak = 0.6 + 0.28 * hash2d(ix, iy, ks + 127);
        const leafH = peak * prof * (0.28 + 0.72 * arch);
        if (leafH > best) best = leafH;
      }
    }
  }
  return best;
};

const sampleTurfField = (
  u: number,
  v: number,
  scale: number,
  bladeWidthTile: number,
  phase: number,
  seed: number,
): number => {
  const fu = fract(u);
  const fv = fract(v);
  const cells = Math.max(8, Math.round(scale));
  const fineCells = cells * 2;
  const matMid = periodicFbm2(fu, fv, cells, cells, 2, seed + 131);
  const matFine = periodicFbm2(fu, fv, fineCells, fineCells, 2, seed + 257);
  const tuftMid = periodicVoronoi2(fu, fv, cells, cells, 0.92, seed + 53);
  const tuftFine = periodicVoronoi2(fu, fv, fineCells, fineCells, 0.94, seed + 173);
  const crownMid = (1 - clamp01(tuftMid.f1 * 1.45)) * (0.42 + 0.58 * tuftMid.cellHash);
  const crownFine = (1 - clamp01(tuftFine.f1 * 1.4)) * (0.38 + 0.62 * tuftFine.cellHash);
  const thatch = 0.1 + 0.07 * matMid + 0.09 * matFine + 0.12 * crownMid + 0.1 * crownFine;
  const leafletCells = Math.max(8, Math.round(scale * 1.15));
  const leaflets = sampleTurfLeaflets(fu, fv, leafletCells, bladeWidthTile, phase, seed);
  // Crisp raised isotropic leaflets over a lower multi-scale thatch bed for clear cavity AO.
  const combined = Math.max(thatch, leaflets * 0.94 + 0.06 * matFine);
  return Math.max(0.16, Math.min(0.84, combined));
};

const overhangLipY = (u: number, lip: number, amplitude: number, seed: number): number => {
  const fu = fract(u);
  const p1 = (seed % 97) * 0.0647;
  const p2 = ((seed * 3) % 89) * 0.0706;
  const p3 = ((seed * 7) % 73) * 0.0861;
  const waveSum =
    0.52 * Math.sin(fu * Math.PI * 2 * 3 + p1) +
    0.3 * Math.sin(fu * Math.PI * 2 * 5 + p2) +
    0.18 * Math.sin(fu * Math.PI * 2 * 9 + p3);
  const jitter = (periodicFbm2(fu, 0.25, 12, 2, 2, seed + 211) - 0.5) * 0.7;
  const offset = Math.max(-1, Math.min(1, waveSum * 0.72 + jitter * 0.45));
  return lip + amplitude * offset;
};

const sampleBevelFrame = (
  u: number,
  v: number,
  border: number,
  recess: number,
  grooveWidthTile: number,
  jointDepth: number,
  scale: number,
): number => {
  const dx = Math.min(fract(u), 1 - fract(u));
  const dy = Math.min(fract(v), 1 - fract(v));
  const d = Math.min(dx, dy);
  const gw = Math.max(0.004, grooveWidthTile);
  const outerBevel = Math.min(border * 0.3, 0.045);
  const innerBevel = Math.min(border * 0.32, 0.048);
  const outerRise = smoothstep(gw * 0.35, outerBevel, d);
  const innerDrop = smoothstep(border - innerBevel, border, d);
  const innerBase = Math.max(0.24, 0.54 - recess * 0.55);
  let h = lerp(0.18, 0.88, outerRise) * (1 - innerDrop) + innerBase * innerDrop;
  const inFrame = d > outerBevel * 0.5 && d < border - gw * 0.5 ? 1 : 0;
  const miter = inFrame * (1 - smoothstep(0, gw * 1.1, Math.abs(dx - dy)));
  const frameGroove = 1 - smoothstep(0, gw * 1.25, Math.abs(d - border));
  h -= miter * jointDepth * 0.2 + frameGroove * jointDepth * 0.26;
  if (scale >= 2) {
    const innerD = border + Math.min(0.11, (0.5 - border) * 0.34);
    const innerGroove = 1 - smoothstep(0, gw * 1.1, Math.abs(d - innerD));
    h -= innerGroove * jointDepth * 0.22;
    if (d > innerD) h -= 0.05 * smoothstep(innerD, innerD + gw * 1.5, d);
  }
  if (scale >= 3 && inFrame) {
    const centerTick = 1 - smoothstep(0, gw * 0.9, Math.min(Math.abs(u - 0.5), Math.abs(v - 0.5)));
    h -= centerTick * jointDepth * 0.16;
  }
  return Math.max(0.04, Math.min(0.96, h));
};

const sampleMasonryBevel = (
  u: number,
  v: number,
  cols: number,
  rows: number,
  stagger: number,
  jointDepth: number,
  bevel: number,
  widthX: number,
  widthY: number,
  seed: number,
): number => {
  const yShift = v * rows;
  const rowIdx = wrapIdx(Math.floor(yShift), rows);
  const xShift = u * cols + 0.25 + stagger * (rowIdx % 2);
  const colIdx = wrapIdx(Math.floor(xShift), cols);
  const lx = fract(xShift) - 0.5;
  const ly = fract(yShift) - 0.5;
  const edgeX = edge(xShift);
  const edgeY = edge(yShift);
  const mX = smoothstep(0, Math.max(1e-4, widthX), edgeX);
  const mY = smoothstep(0, Math.max(1e-4, widthY), edgeY);
  const mortarMask = Math.min(mX, mY);
  const bSpanX = Math.max(widthX + 0.01, bevel);
  const bSpanY = Math.max(widthY + 0.01, bevel * (rows / Math.max(1, cols)));
  const bevX = smoothstep(widthX, bSpanX, edgeX);
  const bevY = smoothstep(widthY, bSpanY, edgeY);
  const chamfer = Math.pow(Math.min(bevX, bevY), 0.85);
  const blockH = (hash2d(colIdx, rowIdx, seed + 41) - 0.5) * 0.1;
  const tiltX = (hash2d(colIdx, rowIdx, seed + 109) - 0.5) * 0.05 * lx;
  const tiltY = (hash2d(colIdx, rowIdx, seed + 173) - 0.5) * 0.05 * ly;
  const wear = (periodicFbm2(u, v, cols * 3, rows * 3, 2, seed + 239) - 0.5) * 0.07;
  const mortarFloor = Math.max(0.02, 0.2 - jointDepth * 0.28);
  const faceHeight = 0.44 + 0.24 * chamfer + blockH + tiltX + tiltY + wear;
  return clamp01(lerp(mortarFloor + wear * 0.3, faceHeight, mortarMask));
};

const sampleMicroFracture = (
  u: number,
  v: number,
  scale: number,
  density: number,
  depth: number,
  width: number,
  seed: number,
): number => {
  const warpX =
    (periodicFbm2(u, v, Math.max(2, scale), Math.max(2, scale), 2, seed + 31) - 0.5) * 0.06;
  const warpY =
    (periodicFbm2(u, v, Math.max(2, scale), Math.max(2, scale), 2, seed + 67) - 0.5) * 0.06;
  const wu = fract(u + warpX);
  const wv = fract(v + warpY);
  const primary = periodicVoronoi2(wu, wv, scale, scale, 0.9, seed);
  const crack1 = 1 - smoothstep(0, Math.max(0.003, width * 1.1), primary.edge);
  const secondaryScale = scale * 2;
  const secondary = periodicVoronoi2(wu, wv, secondaryScale, secondaryScale, 0.92, seed + 157);
  const branchMask = smoothstep(1 - clamp01(density), 1, primary.cellHash2);
  const crack2 =
    branchMask * (1 - smoothstep(0, Math.max(0.002, width * 0.75), secondary.edge)) * 0.65;
  const crack = Math.max(crack1, crack2);
  return clamp01(0.5 - crack * depth * 0.68);
};

const samplePlankGrain = (
  u: number,
  v: number,
  rows: number,
  stagger: number,
  depth: number,
  width: number,
  nails: boolean,
  seed: number,
): number => {
  const rCount = Math.max(1, Math.round(rows));
  const y = v * rCount;
  const rowIdx = wrapIdx(Math.floor(y), rCount);
  const buttOffset = (rowIdx % 2) * stagger + hash2d(0, rowIdx, seed + 13) * 0.35;
  const x = u + buttOffset;
  const plankCol = wrapIdx(Math.floor(x), 1);
  const distLong = edge(y);
  const distButt = edge(x);
  const wx = Math.max(1e-4, width / rCount);
  const wy = Math.max(1e-4, width);
  const seamLong = smoothstep(0, wy, distLong);
  const seamButt = smoothstep(0, wx, distButt);
  const seamMask = Math.min(seamLong, seamButt);
  const bevelLong = smoothstep(wy, wy + 0.09, distLong);
  const bevelButt = smoothstep(wx, wx + 0.035, distButt);
  const chamfer = Math.min(bevelLong, bevelButt);
  const rowSeed = seed + rowIdx * 97 + plankCol * 31;
  const ringWarp = periodicFbm2(u, v, 2, rCount * 3, 2, rowSeed + 19) * 0.35;
  const ringPhase = (y * 3.8 + ringWarp * 4.5 + hash2d(plankCol, rowIdx, seed + 53)) % 1;
  const rings = 0.5 + 0.5 * Math.sin(ringPhase * Math.PI * 2);
  const fibers = periodicFbm2(u, v, 3, rCount * 14, 2, rowSeed + 71);
  const shift = (hash2d(plankCol, rowIdx, seed + 59) - 0.5) * 0.09;
  const woodFace = 0.46 + 0.16 * chamfer + shift + (rings - 0.5) * 0.05 + (fibers - 0.5) * 0.06;
  let h = lerp(Math.max(0.11, 0.26 - depth * 0.25), woodFace, seamMask);
  if (nails && seamMask > 0.6) {
    const ux = fract(x);
    const vy = fract(y);
    const nearLeft = Math.abs(ux - 0.055);
    const nearRight = Math.abs(ux - 0.945);
    const dxNail = Math.min(nearLeft, nearRight);
    for (const ny of [0.27, 0.73] as const) {
      const dNail = Math.hypot(dxNail * rCount * 0.85, (vy - ny) * 0.85);
      const recess = 1 - smoothstep(0.025, 0.062, dNail);
      const head = 1 - smoothstep(0.012, 0.032, dNail);
      h = h - recess * 0.18 + head * 0.09;
    }
  }
  return clamp01(h);
};

export const surfaceKernels: Record<Layer['kernel'], Kernel> = {
  fbm:
    ({ scale: s, octaves }, seed) =>
    (u, v) =>
      periodicFbm2(u, v, s, s, octaves, seed),
  voronoi:
    ({ scale: s }, seed) =>
    (u, v) =>
      1 - clamp01(periodicVoronoi2(u, v, s, s, 0.85, seed).f1),
  cracks:
    ({ scale: s, joint_depth: depth, jitter = 0.85 }, seed, w) =>
    (u, v) =>
      0.5 - depth * (1 - smoothstep(0, w, periodicVoronoi2(u, v, s, s, jitter, seed).edge)),
  planks: ({ scale: s, joint_depth: depth }, seed, w) => {
    const rowMod = Math.max(1, Math.round(s));
    const widthX = w / s;
    return (u, v) => {
      const rowIdx = wrapIdx(Math.floor(v * s + 0.5), rowMod);
      const x = u + 0.25 + 0.5 * (rowIdx % 2);
      const y = v * s + 0.5;
      const base = joints2(x, y, widthX, w, depth);
      const face = jointFaceMask(x, y, widthX, w);
      const plankShift =
        depth > 0 ? (hash2d(Math.floor(x + 0.5), rowIdx, seed + 59) - 0.5) * 0.18 * face : 0;
      const grain = (depth > 0 ? 0.18 : 0.3) * (periodicFbm2(u, v, 2, s * 6, 2, seed) - 0.5);
      return clamp01(base + plankShift * Math.min(1, depth * 2) + grain);
    };
  },
  bricks: ({ scale: s, joint_depth: depth, rows = 2 * s, stagger = 0.5 }, seed, w) => {
    const colMod = Math.max(1, Math.round(s));
    const rowMod = Math.max(1, Math.round(rows));
    const widthX = w * (s / rows);
    const widthY = w;
    return (u, v) => {
      const rowIdx = wrapIdx(Math.floor(v * rows + 0.5), rowMod);
      const x = u * s + 0.25 + stagger * (rowIdx % 2);
      const y = v * rows + 0.5;
      const colIdx = wrapIdx(Math.floor(x + 0.5), colMod);
      const base = joints2(x, y, widthX, widthY, depth);
      const face = jointFaceMask(x, y, widthX, widthY);
      const shift = depth > 0 ? (hash2d(colIdx, rowIdx, seed + 41) - 0.5) * 0.14 * face : 0;
      return clamp01(base + shift * Math.min(1, depth * 2));
    };
  },
  tiles:
    ({ scale: s, joint_depth: depth }, _seed, w) =>
    (u, v) =>
      joints2(u * s + 0.5, v * s + 0.5, w, w, depth),
  strata:
    ({ scale: s }, seed) =>
    (u, v) =>
      wave(v * s + periodicFbm2(u, v, 3, 2, 3, seed)),
  speckle:
    ({ scale: s }, seed) =>
    (u, v) =>
      periodicFbm2(u, v, s, s, 1, seed),
  bark:
    ({ scale: s }, seed) =>
    (u, v) => {
      const plates = periodicVoronoi2(u, v, s * 2, s, 0.78, seed);
      const groove = smoothstep(0.018, 0.09 + plates.cellHash * 0.08, plates.edge);
      const knot = Math.hypot(edge(u + (seed % 17) / 17) * 10, edge(v + (seed % 13) / 13) * 5);
      const collar = 1 - smoothstep(0.1, 0.34, Math.abs(knot - 0.84));
      const fibers = periodicFbm2(u, v, s * 6, s, 3, seed);
      return fibers * (0.7 + 0.3 * groove) * (1 - 0.58 * collar) * smoothstep(0.18, 0.56, knot);
    },
  fibers:
    ({ scale: s }, seed) =>
    (u, v) =>
      periodicFbm2(u, v, s * 6, s, 3, seed),
  ripples: ({ scale: s }, seed) => {
    const f = Math.max(2, Math.round(s));
    return (u, v) => {
      const fbm = periodicFbm2(u, v, f, f, 3, seed);
      const grain = 1 - clamp01(periodicVoronoi2(u, v, f * 2, f * 2, 0.9, seed + 47).f1);
      return clamp01(fbm * 0.72 + grain * 0.28);
    };
  },
  stripes:
    ({ scale: s, pattern, phase }, _seed, w) =>
    (u, v) => {
      if (pattern === 'dashed' && Math.abs(v - 0.5) > 0.32) return 0.5;
      const radius = Math.hypot(u - 0.5, v - 0.5);
      if (pattern === 'rings' && radius > 0.46) return 0.5;
      const coord = pattern === 'rings' ? radius : pattern === 'horizontal' ? v : u;
      return edge(coord * s + 0.5 + phase) < w * 0.5 ? 1 : 0.5;
    },
  blotch:
    ({ scale: s }, seed) =>
    (u, v) =>
      smoothstep(0.3, 0.7, periodicFbm2(u, v, s, s, 3, seed)),
  turf:
    ({ scale: s, phase }, seed, w) =>
    (u, v) =>
      sampleTurfField(u, v, s, w / s, phase, seed),
  overhang:
    ({ scale: s, lip = 0.22, amplitude = 0.08 }, seed) =>
    (u, v) => {
      const lipY = overhangLipY(u, lip, amplitude, seed);
      const mask = 1 - smoothstep(lipY - 0.01, lipY + 0.01, v);
      const strand = periodicFbm2(fract(u), v, Math.max(8, s * 2), 2, 2, seed + 17);
      return clamp01(mask * (0.65 + 0.35 * strand));
    },
  bevel_frame:
    ({ scale: s, border = 0.14, recess = 0.42, joint_depth: depth }, _seed, w) =>
    (u, v) =>
      sampleBevelFrame(u, v, border, recess, w / s, depth, s),
  masonry_bevel: (
    { scale: s, rows = 2 * s, stagger = 0.5, joint_depth: depth, bevel = 0.08 },
    seed,
    w,
  ) => {
    const cols = Math.max(1, Math.round(s));
    const rowCount = Math.max(1, Math.round(rows));
    const widthX = w * (cols / rowCount);
    const widthY = w;
    return (u, v) =>
      sampleMasonryBevel(u, v, cols, rowCount, stagger, depth, bevel, widthX, widthY, seed);
  },
  micro_fracture:
    ({ scale: s, fracture_density = 0.35, joint_depth: depth }, seed, w) =>
    (u, v) =>
      sampleMicroFracture(u, v, Math.max(1, Math.round(s)), fracture_density, depth, w, seed),
  plank_grain:
    ({ scale: s, stagger = 0.5, joint_depth: depth, nails = true }, seed, w) =>
    (u, v) =>
      samplePlankGrain(u, v, s, stagger, depth, w, nails, seed),
};

// Ease high-frequency displacements into the periodic boundary. Match the
// identity and its first derivative at the end of the four-texel transition.
const wrapCoordinate = (value: number, span: number) => {
  const t = fract(value);
  const d = Math.min(t, 1 - t);
  if (d >= span) return t;
  const eased = d * (d / span) * (2 - d / span);
  return t < 0.5 ? eased : 1 - eased;
};

const NOISE_KERNELS: ReadonlySet<Layer['kernel']> = new Set(['fbm', 'speckle', 'blotch', 'fibers']);
const EXACT_PERIODIC_KERNELS: ReadonlySet<Layer['kernel']> = new Set([
  'turf',
  'overhang',
  'bevel_frame',
  'bricks',
  'planks',
  'tiles',
  'masonry_bevel',
  'micro_fracture',
  'plank_grain',
]);
const INTEGER_PERIODIC_KERNELS: ReadonlySet<Layer['kernel']> = new Set([
  'fbm',
  'speckle',
  'blotch',
  'fibers',
  'voronoi',
  'cracks',
  'bark',
  'strata',
  'ripples',
]);
const isPeriodicLayer = (layer: Layer): boolean => {
  if (EXACT_PERIODIC_KERNELS.has(layer.kernel)) return true;
  if (INTEGER_PERIODIC_KERNELS.has(layer.kernel)) return Number.isInteger(layer.scale);
  if (layer.kernel === 'stripes') {
    return layer.pattern !== 'dashed' && layer.pattern !== 'rings' && Number.isInteger(layer.scale);
  }
  return false;
};

const assertUnitOpt = (name: string, field: string, value: number | undefined): void => {
  if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1))
    throw new RangeError(`${name} requires finite ${field} in [0, 1]`);
};

const assertOpenRange = (
  name: string,
  field: string,
  value: number | undefined,
  max: number,
): void => {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0 || value >= max))
    throw new RangeError(`${name} requires finite ${field} strictly between 0 and ${max}`);
};

const assertPosOpt = (name: string, field: string, value: number | undefined): void => {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0))
    throw new RangeError(`${name} requires positive finite ${field}`);
};

const validateLayer = (layer: Layer): void => {
  assertPosOpt(layer.kernel, 'scale', layer.scale);
  if (!Number.isFinite(layer.width) || layer.width < 0)
    throw new RangeError(`${layer.kernel} requires non-negative finite width`);
  if (!Number.isFinite(layer.amount) || layer.amount < 0 || layer.amount > 1)
    throw new RangeError(`${layer.kernel} requires finite amount in [0, 1]`);
  if (layer.kernel === 'bricks' || layer.kernel === 'masonry_bevel') {
    assertPosOpt(layer.kernel, 'rows', layer.rows);
    if (layer.kernel === 'masonry_bevel')
      assertOpenRange('masonry_bevel', 'bevel', layer.bevel, 0.45);
  }
  if (layer.kernel === 'micro_fracture') {
    assertUnitOpt('micro_fracture', 'fracture_density', layer.fracture_density);
  }
  if (layer.kernel === 'bevel_frame') assertOpenRange('bevel_frame', 'border', layer.border, 0.5);
  if (layer.kernel === 'overhang') {
    if (layer.amplitude < 0 || layer.amplitude >= layer.lip)
      throw new RangeError('overhang requires 0 <= amplitude < lip');
    if (!layer.under_ramp || layer.under_ramp.length < 2)
      throw new RangeError('overhang requires under_ramp with at least two colours');
    if (!layer.under_roughness) throw new RangeError('overhang requires under_roughness');
  }
};

const sampleRamp = (
  colors: readonly LinearTriple[],
  height: number,
  quantizeSteps: number,
): LinearTriple => {
  const rampHeight =
    quantizeSteps > 0 ? Math.round(height * quantizeSteps) / quantizeSteps : height;
  const t = clamp01(rampHeight) * (colors.length - 1);
  const lo = Math.min(Math.floor(t), colors.length - 2);
  return mixRgb(colors[lo]!, colors[lo + 1]!, t - lo);
};

const SUBSTRATE_LAYER_BASE = {
  rows: undefined,
  octaves: 3,
  phase: 0,
  pattern: 'vertical',
  joint_depth: 0.5,
  stagger: 0.5,
  lip: 0.22,
  amplitude: 0.08,
  under_ramp: undefined,
  under_roughness: undefined,
  under_seed: undefined,
  under_contrast: 1.35,
  border: 0.14,
  recess: 0.42,
  bevel: 0.08,
  fracture_density: 0.35,
  nails: true,
} as const;

const SUBSTRATE_LAYERS: readonly Layer[] = [
  { ...SUBSTRATE_LAYER_BASE, kernel: 'speckle', scale: 48, width: 2, amount: 0.65 },
  { ...SUBSTRATE_LAYER_BASE, kernel: 'fbm', scale: 25, width: 1, amount: 0.35 },
];

const kernelVorOut: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };

const buildC4LayerField = (layer: Layer, layerSeed: number, w: number): Field | null => {
  if (layer.kernel === 'fbm') return (u, v) => c4Fbm2(u, v, layer.scale, layer.octaves, layerSeed);
  if (layer.kernel === 'speckle') return (u, v) => c4Fbm2(u, v, layer.scale, 1, layerSeed);
  if (layer.kernel === 'blotch')
    return (u, v) => smoothstep(0.3, 0.7, c4Fbm2(u, v, layer.scale, 3, layerSeed));
  if (layer.kernel === 'voronoi') {
    const grid = getVoronoiGrid(layer.scale, layer.scale, 0.85, layerSeed, true);
    return (u, v) => {
      evalVoronoiGrid(u, v, grid, kernelVorOut, true);
      return 1 - clamp01(kernelVorOut.f1);
    };
  }
  if (layer.kernel === 'cracks') {
    const grid = getVoronoiGrid(layer.scale, layer.scale, 0.85, layerSeed, true);
    const depth = layer.joint_depth;
    return (u, v) => {
      evalVoronoiGrid(u, v, grid, kernelVorOut, false);
      return 0.5 - depth * (1 - smoothstep(0, w, kernelVorOut.edge));
    };
  }
  if (layer.kernel !== 'micro_fracture') return null;
  const s = Math.max(1, Math.round(layer.scale));
  const density = layer.fracture_density ?? 0.35;
  const depth = layer.joint_depth;
  const g1 = getVoronoiGrid(s, s, 0.9, layerSeed, true);
  const g2 = getVoronoiGrid(s * 2, s * 2, 0.92, layerSeed + 157, true);
  return (u, v) => {
    evalVoronoiGrid(u, v, g1, kernelVorOut, false);
    const crack1 = 1 - smoothstep(0, Math.max(0.003, w * 1.1), kernelVorOut.edge);
    const branchMask = smoothstep(1 - clamp01(density), 1, kernelVorOut.cellHash2);
    evalVoronoiGrid(u, v, g2, kernelVorOut, false);
    const crack2 =
      branchMask * (1 - smoothstep(0, Math.max(0.002, w * 0.75), kernelVorOut.edge)) * 0.65;
    return clamp01(0.5 - Math.max(crack1, crack2) * depth * 0.68);
  };
};

const weightedField = (
  layers: readonly Layer[],
  indices: readonly number[],
  seed: number,
  size: number,
  noiseScale: number,
  c4 = false,
): Field => {
  const entries = indices.map((idx) => {
    const layer = layers[idx]!;
    const unitScale =
      layer.kernel === 'bricks' || layer.kernel === 'masonry_bevel'
        ? (layer.rows ?? 2 * layer.scale)
        : layer.scale;
    const w = (layer.width * unitScale) / size;
    const layerSeed = seed + idx * 103;
    const field =
      (c4 ? buildC4LayerField(layer, layerSeed, w) : null) ??
      surfaceKernels[layer.kernel](layer, layerSeed, w);
    return {
      weight: layer.amount,
      isNoise: NOISE_KERNELS.has(layer.kernel),
      isExact: isPeriodicLayer(layer),
      field,
    };
  });
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
  const needsWrap = entries.some((entry) => !entry.isExact);
  if (entries.length === 1 && !needsWrap && noiseScale === 1) {
    const field = entries[0]!.field;
    return (u, v) => field(u - Math.floor(u), v - Math.floor(v));
  }
  const span = Math.min(0.125, 4 / size);
  return (u, v) => {
    const rx = fract(u);
    const ry = fract(v);
    const wx = needsWrap ? wrapCoordinate(u, span) : rx;
    const wy = needsWrap ? wrapCoordinate(v, span) : ry;
    let height = 0;
    for (const entry of entries) {
      const raw = entry.isExact ? entry.field(rx, ry) : entry.field(wx, wy);
      const val = noiseScale !== 1 && entry.isNoise ? 0.5 + (raw - 0.5) * noiseScale : raw;
      height += entry.weight * val;
    }
    return height / total;
  };
};

// Exact midpoint contrast inside the linear core, C1 shoulder past 0.45 so deep
// grooves and rounded crowns keep smooth normals instead of clipping flat.
const applyHeightContrast = (height: number, contrast: number): number => {
  const d = (height - 0.5) * contrast;
  const a = Math.abs(d);
  if (a <= 0.45) return 0.5 + d;
  return 0.5 + Math.sign(d) * (0.45 + 0.045 * Math.tanh((a - 0.45) / 0.045));
};

interface SurfaceControls {
  readonly profile: BoundMaterialProfile;
  readonly contrast: number;
  readonly roughBase: number;
  readonly roughFromHeight: number;
  readonly rgbMid: LinearTriple | undefined;
  readonly contrastScale: number;
  readonly quantizeSteps: number;
  readonly clampDryRoughness?: boolean;
  readonly clampDryRgb?: boolean;
}

const scaleRgbContrast = (
  rgb: LinearTriple,
  midRgb: LinearTriple,
  contrastScale: number,
  quantizeSteps: number,
): LinearTriple =>
  quantizeRgb(
    [
      clamp01(midRgb[0] + (rgb[0] - midRgb[0]) * contrastScale),
      clamp01(midRgb[1] + (rgb[1] - midRgb[1]) * contrastScale),
      clamp01(midRgb[2] + (rgb[2] - midRgb[2]) * contrastScale),
    ],
    quantizeSteps,
  );

const applySurfaceControls = (sample: MaterialSample, c: SurfaceControls): MaterialSample => {
  const height = applyHeightContrast(sample.height, c.contrast);
  const rawRgb = c.rgbMid
    ? scaleRgbContrast(sample.rgb, c.rgbMid, c.contrastScale, c.quantizeSteps)
    : sample.rgb;
  const rgb = c.clampDryRgb ? clampDryReflectance(rawRgb) : rawRgb;
  const ref = c.profile.roughness;
  const ratio = c.profile.relief.policy === 'none' || ref <= 0 ? 1 : sample.roughness / ref;
  const scaledR = clamp01((c.roughBase + height * c.roughFromHeight) * ratio);
  const roughness = c.clampDryRoughness ? clampDryRoughness(scaledR) : scaledR;
  return { height, rgb, roughness };
};

const compileStructuredWithControls = (
  layers: readonly Layer[],
  ctx: MaterialContext,
  totalWeight: number,
  controls: SurfaceControls,
): ((u: number, v: number) => MaterialSample) | undefined => {
  const compiled = compileStructuredMaterial(layers, ctx);
  if (!compiled) return undefined;
  if (compiled.residualIndices.length === 0) {
    return (u, v) => applySurfaceControls(compiled.sample(u, v), controls);
  }
  const residualWeight = compiled.residualIndices.reduce((sum, i) => sum + layers[i]!.amount, 0);
  const blend = residualWeight / totalWeight;
  const c4 = classifyMaterialSymmetry(layers, ctx.surfaceMaterial) === 'neutral';
  const residualField = weightedField(
    layers,
    compiled.residualIndices,
    ctx.seed,
    ctx.size,
    ctx.noiseScale,
    c4,
  );
  return (u, v) => {
    const raw = compiled.sample(u, v);
    const delta = (residualField(u, v) - 0.5) * blend;
    const blended: MaterialSample = {
      height: clamp01(raw.height + delta),
      rgb: quantizeRgb(scaleRgb(raw.rgb, 1 + delta * 0.3), ctx.quantizeSteps),
      roughness: raw.roughness,
    };
    return applySurfaceControls(blended, controls);
  };
};

interface OverhangOutputPolicy {
  readonly contrastScale: number;
  readonly quantizeSteps: number;
  readonly turfMidRgb: LinearTriple | undefined;
  readonly underMidRgb: LinearTriple | undefined;
  readonly turfDryRgb: boolean;
  readonly soilDryRgb: boolean;
}

const resolveOverhangRgb = (
  rgb: LinearTriple,
  midRgb: LinearTriple | undefined,
  clampDry: boolean,
  policy: OverhangOutputPolicy,
): LinearTriple => {
  const out = midRgb
    ? scaleRgbContrast(rgb, midRgb, policy.contrastScale, policy.quantizeSteps)
    : rgb;
  return clampDry ? clampDryReflectance(out) : out;
};

const resolveOverhangHeight = (height: number, contrastScale: number): number =>
  contrastScale === 1 ? height : clamp01(0.5 + (height - 0.5) * contrastScale);

const buildOverhangSampler = (
  layers: readonly Layer[],
  overhangIdx: number,
  recipe: RecipeInput,
  baseCtx: MaterialContext,
  contrastScale: number,
) => {
  const { colors, quantizeSteps } = baseCtx;
  const overhangLayer = layers[overhangIdx]!;
  const overhangSeed = recipe.seed + overhangIdx * 103;
  const isNeutral = getRampMeta(colors).isNeutralMultiplier;
  const turfDryRough = isDryNonmetal(recipe.metallic, recipe.roughness.base);
  const turfProfile = bindMaterialProfile('terrain_meadow');
  const turfCtx: MaterialContext = { ...baseCtx, profile: turfProfile };
  const turfControls: SurfaceControls = {
    profile: turfProfile,
    contrast: recipe.contrast,
    roughBase: recipe.roughness.base,
    roughFromHeight: recipe.roughness.from_height,
    rgbMid: undefined,
    contrastScale: 1,
    quantizeSteps,
    clampDryRoughness: turfDryRough,
  };
  const turfLayer = layers.find((l) => l.kernel === 'turf');
  const turfScale = turfLayer?.scale ?? Math.max(10, overhangLayer.scale);
  const turfPhase = turfLayer?.phase ?? 0;
  const sampleTurf = (u: number, v: number): MaterialSample =>
    applySurfaceControls(sampleDenseGrass(u, v, turfScale, turfPhase, turfCtx), turfControls);
  const underRamp = overhangLayer.under_ramp!.map((c) => toLinear(srgbFromHex(c)));
  const underRough = overhangLayer.under_roughness!;
  const underNeutral = getRampMeta(underRamp).isNeutralMultiplier;
  const soilDryRough = isDryNonmetal(recipe.metallic, underRough.base);
  const soilProfile = bindMaterialProfile('terrain_soil');
  const outPolicy: OverhangOutputPolicy = {
    contrastScale,
    quantizeSteps,
    turfMidRgb: contrastScale !== 1 ? sampleRamp(colors, 0.5, quantizeSteps) : undefined,
    underMidRgb: contrastScale !== 1 ? sampleRamp(underRamp, 0.5, quantizeSteps) : undefined,
    turfDryRgb: turfDryRough && !isNeutral,
    soilDryRgb: soilDryRough && !underNeutral,
  };
  const underCtx: MaterialContext = {
    ...baseCtx,
    colors: underRamp,
    seed: overhangLayer.under_seed ?? recipe.seed + 307,
    reliefDepthM: 0.02,
    profile: soilProfile,
  };
  const soilSample = compileStructuredWithControls(SUBSTRATE_LAYERS, underCtx, 1, {
    profile: soilProfile,
    contrast: overhangLayer.under_contrast,
    roughBase: underRough.base,
    roughFromHeight: underRough.from_height,
    rgbMid: undefined,
    contrastScale: 1,
    quantizeSteps,
    clampDryRoughness: soilDryRough,
  })!;
  const lipCache = new Map<number, number>();
  return (u: number, v: number, size: number = recipe.size) => {
    const fu = fract(u);
    let lipY = lipCache.get(fu);
    if (lipY === undefined) {
      lipY = overhangLipY(fu, overhangLayer.lip, overhangLayer.amplitude, overhangSeed);
      if (lipCache.size < 1024) lipCache.set(fu, lipY);
    }
    const feather = 1.25 / Math.max(1, size);
    const mask = 1 - smoothstep(lipY - feather, lipY + feather, v);
    if (mask >= 1) {
      const turfPbr = sampleTurf(u, v);
      const lipCurl = 0.08 * smoothstep(Math.max(0, lipY - 0.05), lipY, v);
      const turfOutH = Math.min(0.96, 0.44 + 0.48 * clamp01(turfPbr.height + lipCurl));
      return {
        height: resolveOverhangHeight(turfOutH, contrastScale),
        rgb: resolveOverhangRgb(turfPbr.rgb, outPolicy.turfMidRgb, outPolicy.turfDryRgb, outPolicy),
        roughness: turfPbr.roughness,
      };
    }
    const soil = soilSample(u, v);
    const distBelow = v - lipY;
    const lipShadow = distBelow > 0 ? Math.max(0, 1 - distBelow / 0.06) : 0;
    const dirtOutH = Math.max(0.02, soil.height * 0.46 - 0.08 * lipShadow);
    const shade = 1 - 0.08 * lipShadow;
    const dirtRgb: LinearTriple =
      shade === 1 ? soil.rgb : [soil.rgb[0] * shade, soil.rgb[1] * shade, soil.rgb[2] * shade];
    const soilRgb = resolveOverhangRgb(
      dirtRgb,
      outPolicy.underMidRgb,
      outPolicy.soilDryRgb,
      outPolicy,
    );
    if (mask <= 0) {
      return {
        height: resolveOverhangHeight(dirtOutH, contrastScale),
        rgb: soilRgb,
        roughness: soil.roughness,
      };
    }
    const turfPbr = sampleTurf(u, v);
    const lipCurl = 0.08 * smoothstep(Math.max(0, lipY - 0.05), lipY, v);
    const turfOutH = Math.min(0.96, 0.44 + 0.48 * clamp01(turfPbr.height + lipCurl));
    const turfRgb = resolveOverhangRgb(
      turfPbr.rgb,
      outPolicy.turfMidRgb,
      outPolicy.turfDryRgb,
      outPolicy,
    );
    return {
      height: resolveOverhangHeight(clamp01(lerp(dirtOutH, turfOutH, mask)), contrastScale),
      rgb: mixRgb(soilRgb, turfRgb, mask),
      roughness: clamp01(lerp(soil.roughness, turfPbr.roughness, mask)),
    };
  };
};

export const surfaceSampler = (
  recipe: RecipeInput,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
  targetSize?: number,
  surfaceMaterial?: string,
  masonryCap = false,
) => {
  for (const layer of recipe.layers) validateLayer(layer);
  const overhangCount = recipe.layers.filter((layer) => layer.kernel === 'overhang').length;
  if (overhangCount > 1) throw new RangeError('overhang cannot be composed recursively');

  const layers = recipe.layers.filter((layer) => layer.amount > 0);
  const totalWeight = layers.reduce((sum, layer) => sum + layer.amount, 0);
  if (!Number.isFinite(totalWeight) || totalWeight <= 0)
    throw new RangeError('surface_texture requires a positive total layer weight');

  const colors = recipe.ramp.map((c) => toLinear(srgbFromHex(c)));
  const { base, from_height } = recipe.roughness;
  const defaults = DEFAULT_ASHFOX_SETTINGS.blocks;
  const quantizeSteps = blocks.maxColors === defaults.maxColors ? 0 : blocks.maxColors - 1;
  const noiseScale =
    blocks.noiseStrength === defaults.noiseStrength
      ? 1
      : blocks.noiseStrength / defaults.noiseStrength;
  const contrastScale =
    blocks.groundContrastMax === defaults.groundContrastMax
      ? 1
      : blocks.groundContrastMax / defaults.groundContrastMax;
  const effectiveSize = targetSize ?? recipe.size;
  const overhangIdx = layers.findIndex((layer) => layer.kernel === 'overhang');
  const profile = bindMaterialProfile(
    overhangIdx >= 0
      ? 'terrain_meadow'
      : resolveCanonicalMaterialId(layers, colors, recipe.metallic, surfaceMaterial),
  );
  const baseCtx: MaterialContext = {
    colors,
    seed: recipe.seed,
    size: effectiveSize,
    quantizeSteps,
    noiseScale,
    surfaceMaterial,
    masonryCap,
    reliefDepthM: recipe.relief,
    metallic: recipe.metallic,
    profile,
  };

  if (overhangIdx >= 0) {
    return buildOverhangSampler(layers, overhangIdx, recipe, baseCtx, contrastScale);
  }

  const dryRough = isDryNonmetal(recipe.metallic, base);
  const dryRgb = dryRough && !getRampMeta(colors).isNeutralMultiplier;
  const contrast = recipe.contrast * contrastScale;
  const structured = compileStructuredWithControls(layers, baseCtx, totalWeight, {
    profile,
    contrast,
    roughBase: base,
    roughFromHeight: from_height,
    rgbMid: contrastScale === 1 ? undefined : sampleRamp(colors, 0.5, quantizeSteps),
    contrastScale,
    quantizeSteps,
    clampDryRoughness: dryRough,
    clampDryRgb: dryRgb,
  });
  if (structured) return structured;

  const c4 = classifyMaterialSymmetry(layers, surfaceMaterial) === 'neutral';
  const sample = weightedField(
    layers,
    layers.map((_layer, i) => i),
    recipe.seed,
    effectiveSize,
    noiseScale,
    c4,
  );
  const applyMicro =
    profile.relief.policy === 'detail' &&
    !layers.every((l) => l.kernel === 'stripes' && l.width === 0);
  return (u: number, v: number) => {
    const microSignal = applyMicro
      ? sampleMicroRelief(u, v, recipe.seed, effectiveSize, profile, c4)
      : 0;
    const height = clamp01(
      0.5 +
        (sample(u, v) - 0.5) * contrast +
        microSignalHeightDelta(microSignal, profile, recipe.relief) * noiseScale,
    );
    const rawRgb = sampleRamp(colors, height, quantizeSteps);
    const rawR = clamp01(
      base + height * from_height - microSignal * profile.relief.roughnessFromRelief * noiseScale,
    );
    return {
      height,
      rgb: dryRgb ? clampDryReflectance(rawRgb) : rawRgb,
      roughness: dryRough ? clampDryRoughness(rawR) : rawR,
    };
  };
};

const MODEL_LAYER = { octaves: 3, phase: 0, pattern: 'vertical', joint_depth: 0.5 } as const;
export const modelSurfaceField = (mode: GrainMode, seed: number): Field => {
  if (mode === 'brushed' || mode === 'fur' || mode === 'cloth') {
    const f = surfaceKernels.fibers({ ...MODEL_LAYER, scale: 1 }, seed, 0);
    if (mode === 'fur') return f;
    return mode === 'brushed' ? (u, v) => f(v, u) : (u, v) => 0.5 * (f(u, v) + f(v, u));
  }
  if (mode === 'wood') return surfaceKernels.strata({ ...MODEL_LAYER, scale: 4 }, seed, 0);
  if (mode === 'soft') return surfaceKernels.voronoi({ ...MODEL_LAYER, scale: 6 }, seed, 0);
  const clustered = mode === 'clustered';
  return surfaceKernels.fbm(
    { ...MODEL_LAYER, scale: clustered ? 4 : 3, octaves: clustered ? 3 : 2 },
    seed,
    0,
  );
};
export const modelSurfaceRoughness = (base: number, height: number, variation: number): number =>
  clamp01(base + (0.5 - height) * variation);
