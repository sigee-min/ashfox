/**
 * Block-scale terrain tile style gates: one rule set for every tile. Albedo must stay a small
 * clustered palette without outlines or painted light, edges must continue their neighbours, and
 * relief and roughness must come from authored per-pixel channels rather than the colour.
 */

import { resolveSettings, type AshfoxSettingsOverride } from '../../settings';

/** One tile at its authored source resolution. */
export interface TileStyleSurface {
  readonly size: number;
  /** RGBA8, `size * size * 4`. */
  readonly rgba: Uint8Array;
  /** Authored height `0..1` per pixel, or null when the tile authors none. */
  readonly height: Float32Array | null;
  /** Authored roughness `0..1` per pixel, or null when the tile authors none. */
  readonly roughness: Float32Array | null;
  /** Paint layer per pixel; luminance spread is judged per layer (e.g. a lip's cap and soil). */
  readonly regions: readonly string[];
}

interface TileStyleInput {
  readonly id: string;
  readonly surface: TileStyleSurface;
  /** Hard surfaces (stone, timber) get the wider luminance budget. */
  readonly hard: boolean;
  /** Surfaces continuing each edge; null where the tile is not continued (a lip's cap). */
  readonly left: TileStyleSurface | null;
  readonly right: TileStyleSurface | null;
  readonly above: TileStyleSurface | null;
  readonly below: TileStyleSurface | null;
}

type TileStyleGateId =
  | 'palette_tones'
  | 'luminance_spread'
  | 'isolated_pixels'
  | 'adjacent_contrast'
  | 'laplacian_energy'
  | 'outline_lines'
  | 'edge_seams'
  | 'edge_line_bias'
  | 'baked_lighting'
  | 'authored_height'
  | 'pixel_roughness';

interface TileStyleGate {
  readonly id: TileStyleGateId;
  readonly passed: boolean;
  readonly value: number;
  readonly limit: number;
}

interface TileStyleReport {
  readonly id: string;
  readonly passed: boolean;
  readonly gates: readonly TileStyleGate[];
}

const TILE_STYLE_LIMITS = {
  minTones: 4,
  hardLuminanceRatio: 2.0,
  looseMaxAdjDelta: 0.035,
  hardMaxAdjDelta: 0.06,
  looseMaxLaplacian: 0.035,
  hardMaxLaplacian: 0.06,
  maxOutlineRun: 10,
  maxSeamRatio: 1.35,
  maxEdgeBias: 1.35,
  maxLightCorrelation: 0.4,
} as const;

const lumaAt = (rgba: Uint8Array, i: number): number =>
  Math.fround(0.2126 * rgba[i * 4]! + 0.7152 * rgba[i * 4 + 1]! + 0.0722 * rgba[i * 4 + 2]!);
const lumas = (s: TileStyleSurface): Float32Array =>
  Float32Array.from({ length: s.size * s.size }, (_, i) => lumaAt(s.rgba, i));
const colorKey = (s: TileStyleSurface, i: number): number =>
  (s.rgba[i * 4]! << 16) | (s.rgba[i * 4 + 1]! << 8) | s.rgba[i * 4 + 2]!;
const wrap = (v: number, n: number): number => ((v % n) + n) % n;

const quantile = (sorted: readonly number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
const p90 = (values: readonly number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(0.9 * (sorted.length - 1))]!;
};

// With no interior contrast, only an identical continuation passes. Report a finite
// value strictly above the gate limit for every nonzero jump.
const normalizedJump = (jump: number, baseline: number, limit: number): number =>
  baseline === 0 ? (jump === 0 ? 0 : limit + 1) : jump / baseline;

const gate = (id: TileStyleGateId, value: number, limit: number, passed: boolean) => ({
  id,
  passed,
  value: Math.round(value * 1000) / 1000,
  limit,
});

const luminanceSpread = (s: TileStyleSurface, luma: Float32Array): number => {
  let worst = 0;
  for (const region of new Set(s.regions)) {
    const values: number[] = [];
    for (let i = 0; i < luma.length; i += 1) if (s.regions[i] === region) values.push(luma[i]!);
    values.sort((a, b) => a - b);
    worst = Math.max(worst, quantile(values, 0.95) / Math.max(1, quantile(values, 0.05)));
  }
  return worst;
};

const isolatedShare = (s: TileStyleSurface): number => {
  const n = s.size;
  let isolated = 0;
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const i = y * n + x;
      const near = [x > 0 && i - 1, x < n - 1 && i + 1, y > 0 && i - n, y < n - 1 && i + n];
      const key = colorKey(s, i);
      if (!near.some((j) => j !== false && colorKey(s, j) === key)) isolated += 1;
    }
  }
  return isolated / (n * n);
};

// Thin dark lines: pixels darker than both opposite neighbours; the largest 8-connected run.
const thinDarkMask = (n: number, luma: Float32Array): Uint8Array =>
  Uint8Array.from({ length: n * n }, (_, i) => {
    const x = i % n;
    const y = Math.floor(i / n);
    const l = luma[i]!;
    const h = x > 0 && x < n - 1 && l < 0.86 * Math.min(luma[i - 1]!, luma[i + 1]!);
    const v = y > 0 && y < n - 1 && l < 0.86 * Math.min(luma[i - n]!, luma[i + n]!);
    return h || v ? 1 : 0;
  });

const NEIGHBOUR_STEPS = [-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => [dx, dy] as const));

const neighbours8 = (p: number, n: number): number[] => {
  const out: number[] = [];
  const px = p % n;
  const py = Math.floor(p / n);
  for (const [dx, dy] of NEIGHBOUR_STEPS) {
    const qx = px + dx;
    const qy = py + dy;
    if (qx >= 0 && qy >= 0 && qx < n && qy < n) out.push(qy * n + qx);
  }
  return out;
};

const runSize = (start: number, n: number, mask: Uint8Array, seen: Uint8Array): number => {
  let count = 0;
  const stack = [start];
  seen[start] = 1;
  while (stack.length > 0) {
    count += 1;
    for (const q of neighbours8(stack.pop()!, n)) {
      if (!mask[q] || seen[q]) continue;
      seen[q] = 1;
      stack.push(q);
    }
  }
  return count;
};

const longestOutline = (n: number, luma: Float32Array): number => {
  const thin = thinDarkMask(n, luma);
  const seen = new Uint8Array(n * n);
  let longest = 0;
  for (let start = 0; start < n * n; start += 1) {
    if (thin[start] && !seen[start]) longest = Math.max(longest, runSize(start, n, thin, seen));
  }
  return longest;
};

const linePair = (
  n: number,
  a: Uint8Array,
  aStart: number,
  b: Uint8Array,
  bStart: number,
  stride: number,
): number => {
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const ai = aStart + i * stride;
    const bi = bStart + i * stride;
    sum +=
      Math.abs(a[ai]! - b[bi]!) +
      Math.abs(a[ai + 1]! - b[bi + 1]!) +
      Math.abs(a[ai + 2]! - b[bi + 2]!);
  }
  return sum / n;
};

// An edge pair must look like an ordinary interior pair of adjacent lines (p90 of interior diffs).
// Steps and offsets are in packed RGBA bytes.
const seamAlong = (
  n: number,
  rgba: Uint8Array,
  neighbour: Uint8Array,
  lineStep: number,
  pixelStep: number,
): number => {
  const interior: number[] = [];
  for (let k = 0; k < n - 1; k += 1) {
    interior.push(linePair(n, rgba, k * lineStep, rgba, (k + 1) * lineStep, pixelStep));
  }
  const jump = linePair(n, rgba, (n - 1) * lineStep, neighbour, 0, pixelStep);
  return normalizedJump(jump, p90(interior), TILE_STYLE_LIMITS.maxSeamRatio);
};

const seamRatio = (input: TileStyleInput): number => {
  const { size: n, rgba } = input.surface;
  const right = input.right ? seamAlong(n, rgba, input.right.rgba, 4, n * 4) : 0;
  const below = input.below ? seamAlong(n, rgba, input.below.rgba, n * 4, 4) : 0;
  return Math.max(right, below);
};

// A whole edge row or column brighter or darker than both its neighbours (inside and across the
// seam) reads as a line between stacked blocks; it is compared with the same measure inside.
// Luminance across the tile edge: sample only the continuing neighbour's edge, retaining the
// same float32 precision as the main tile's cached luma grid.
const edgeSampler =
  (input: TileStyleInput, luma: Float32Array) =>
  (x: number, y: number): number => {
    const n = input.surface.size;
    if (x < 0) return lumaAt(input.left!.rgba, y * n + x + n);
    if (x >= n) return lumaAt(input.right!.rgba, y * n + x - n);
    if (y < 0) return lumaAt(input.above!.rgba, (y + n) * n + x);
    if (y >= n) return lumaAt(input.below!.rgba, (y - n) * n + x);
    return luma[y * n + x]!;
  };

const edgeLineBias = (input: TileStyleInput, luma: Float32Array): number => {
  const n = input.surface.size;
  const at = edgeSampler(input, luma);
  const rowMean = (y: number): number => {
    let s = 0;
    for (let x = 0; x < n; x += 1) s += at(x, y);
    return s / n;
  };
  const colMean = (x: number): number => {
    let s = 0;
    for (let y = 0; y < n; y += 1) s += at(x, y);
    return s / n;
  };
  const mean = luma.reduce((a, b) => a + b, 0) / luma.length;
  const bias = (f: (k: number) => number, k: number) => Math.abs(f(k) - (f(k - 1) + f(k + 1)) / 2);
  const interior: number[] = [];
  for (let k = 1; k < n - 1; k += 1) interior.push(bias(rowMean, k), bias(colMean, k));
  const edges: number[] = [];
  if (input.left && input.right) edges.push(bias(colMean, 0), bias(colMean, n - 1));
  if (input.above && input.below) edges.push(bias(rowMean, 0), bias(rowMean, n - 1));
  // Apply the luminance floor to the baseline rather than dividing every bias by mean.
  return normalizedJump(
    Math.max(0, ...edges),
    Math.max(0.02 * mean, p90(interior)),
    TILE_STYLE_LIMITS.maxEdgeBias,
  );
};

const correlation = (a: Float32Array, b: Float32Array): number => {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i += 1) {
    ma += a[i]!;
    mb += b[i]!;
  }
  ma /= n;
  mb /= n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i += 1) {
    const da = a[i]! - ma;
    const db = b[i]! - mb;
    sab += da * db;
    saa += da * da;
    sbb += db * db;
  }
  return sab / Math.sqrt(saa * sbb || 1);
};

// Painted light shows up as albedo that brightens on slopes facing one direction.
const bakedLighting = (s: TileStyleSurface, luma: Float32Array): number => {
  const h = s.height;
  if (!h) return 0;
  const n = s.size;
  const at = (x: number, y: number): number => h[wrap(y, n) * n + wrap(x, n)]!;
  let worst = 0;
  for (let k = 0; k < 8; k += 1) {
    const cx = Math.cos((k * Math.PI) / 4);
    const cy = Math.sin((k * Math.PI) / 4);
    const slope = Float32Array.from({ length: n * n }, (_, i) => {
      const x = i % n;
      const y = Math.floor(i / n);
      return cx * (at(x + 1, y) - at(x - 1, y)) + cy * (at(x, y + 1) - at(x, y - 1));
    });
    worst = Math.max(worst, Math.abs(correlation(luma, slope)));
  }
  return worst;
};

const distinctCount = (values: Float32Array | null): number =>
  values ? new Set(Array.from(values, (v) => Math.round(v * 35))).size : 0;

const tileFrequencyMetrics = (
  n: number,
  luma: Float32Array,
): { readonly adjDelta: number; readonly laplacian: number } => {
  let sumAdj = 0;
  let sumLap = 0;
  for (let y = 0; y < n; y += 1) {
    const up = ((y + n - 1) % n) * n;
    const mid = y * n;
    const dn = ((y + 1) % n) * n;
    for (let x = 0; x < n; x += 1) {
      const xr = (x + 1) % n;
      const xl = (x + n - 1) % n;
      const c = luma[mid + x]!;
      const rx = luma[mid + xr]!;
      const dy = luma[dn + x]!;
      sumAdj += (Math.abs(c - rx) + Math.abs(c - dy)) / 510;
      sumLap += Math.abs(4 * c - rx - luma[mid + xl]! - dy - luma[up + x]!) / 1020;
    }
  }
  const area = n * n;
  return { adjDelta: sumAdj / area, laplacian: sumLap / area };
};

/** Evaluates one terrain tile against the block-scale style & eye-comfort gates. */
export const evaluateTileStyle = (
  input: TileStyleInput,
  settings?: AshfoxSettingsOverride,
): TileStyleReport => {
  const s = input.surface;
  const L = TILE_STYLE_LIMITS;
  const audit = resolveSettings(settings).audit;
  const luma = lumas(s);
  const tones = new Set(Array.from({ length: s.size * s.size }, (_, i) => colorKey(s, i))).size;
  const spreadLimit = input.hard ? L.hardLuminanceRatio : audit.maxGroundLuminanceSpread;
  const adjLimit = input.hard ? L.hardMaxAdjDelta : L.looseMaxAdjDelta;
  const lapLimit = input.hard ? L.hardMaxLaplacian : L.looseMaxLaplacian;
  const spread = luminanceSpread(s, luma);
  const isolated = isolatedShare(s);
  const { adjDelta, laplacian } = tileFrequencyMetrics(s.size, luma);
  const outline = longestOutline(s.size, luma);
  const seam = seamRatio(input);
  const bias = edgeLineBias(input, luma);
  const light = bakedLighting(s, luma);
  const heights = distinctCount(s.height);
  const roughness = distinctCount(s.roughness);
  const gates: TileStyleGate[] = [
    gate(
      'palette_tones',
      tones,
      audit.maxBlockColors,
      tones >= L.minTones && tones <= audit.maxBlockColors,
    ),
    gate('luminance_spread', spread, spreadLimit, spread <= spreadLimit),
    gate('isolated_pixels', isolated, audit.maxConfettiRatio, isolated < audit.maxConfettiRatio),
    gate('adjacent_contrast', adjDelta, adjLimit, adjDelta <= adjLimit),
    gate('laplacian_energy', laplacian, lapLimit, laplacian <= lapLimit),
    gate('outline_lines', outline, L.maxOutlineRun, outline < L.maxOutlineRun),
    gate('edge_seams', seam, L.maxSeamRatio, seam <= L.maxSeamRatio),
    gate('edge_line_bias', bias, L.maxEdgeBias, bias <= L.maxEdgeBias),
    gate('baked_lighting', light, L.maxLightCorrelation, light <= L.maxLightCorrelation),
    gate('authored_height', heights, 2, heights >= 2),
    gate('pixel_roughness', roughness, 2, roughness >= 2),
  ];
  return { id: input.id, passed: gates.every((g) => g.passed), gates };
};
