import { gradeForAudit } from '@ashfox/internal-contracts';
import type { SpriteProduct } from '../../compiler/sprite/contract';
import { resolveSettings, type AshfoxSettingsOverride } from '../../settings';
import { weightedSrgbLuminance } from '../../textures/oklch';
type IndexedArt = Pick<
  SpriteProduct,
  'profile' | 'raster' | 'palette' | 'separation' | 'deliberate'
>;
type Reason =
  | 'color-budget'
  | 'undeclared-alpha'
  | 'outside-palette'
  | 'empty'
  | 'isolated'
  | 'spike'
  | 'double-step'
  | 'off-center'
  | 'lost-detail'
  | 'low-contrast';

const value = (rgb: number) => weightedSrgbLuminance(rgb >>> 16, (rgb >>> 8) & 255, rgb & 255);

const inspect = (art: IndexedArt, budget: number) => {
  const { width: w, height: h, rgba } = art.raster;
  const pixels = new Int32Array(w * h).fill(-1);
  const palette = new Set(art.palette);
  const inks = new Set(art.palette.map((sample) => sample >>> 8));
  const used = new Set<number>();
  const findings = new Map<Reason, { count: number; x: number; y: number }>();
  const flag = (reason: Reason, x: number, y: number) => {
    const prior = findings.get(reason);
    if (prior) prior.count++;
    else findings.set(reason, { count: 1, x, y });
  };
  let left = w,
    top = h,
    right = -1,
    bottom = -1,
    occupied = 0;
  for (let i = 0; i < pixels.length; i++) {
    const a = rgba.at(4 * i + 3);
    if (!a) continue;
    const x = i % w;
    const y = (i - x) / w;
    const color = (rgba.at(4 * i)! << 16) | (rgba.at(4 * i + 1)! << 8) | rgba.at(4 * i + 2)!;
    const sample = color * 256 + a;
    if (!palette.has(sample)) flag(inks.has(color) ? 'undeclared-alpha' : 'outside-palette', x, y);
    pixels[i] = color;
    if (!used.has(sample)) {
      if (used.size >= budget) flag('color-budget', x, y);
      used.add(sample);
    }
    occupied++;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  if (!occupied) flag('empty', 0, 0);
  const get = (x: number, y: number) => {
    if (art.profile === 'tile') return pixels[(((y % h) + h) % h) * w + (((x % w) + w) % w)]!;
    return x < 0 || x >= w || y < 0 || y >= h ? -1 : pixels[y * w + x]!;
  };
  return { pixels, used, occupied, findings, flag, get, left, top, right, bottom };
};

type Scan = ReturnType<typeof inspect>;

// A diagonal with an extra 2x2 lump between two single-width steps.
// Require both flanks to be clear to avoid treating a solid corner as a double.
const doubled = (get: Scan['get'], x: number, y: number, d: number) =>
  get(x - d, y - 1) >= 0 &&
  get(x + d, y) >= 0 &&
  get(x, y + 1) >= 0 &&
  get(x + d, y + 1) >= 0 &&
  get(x + 2 * d, y + 2) >= 0 &&
  get(x - d, y) < 0 &&
  get(x, y - 1) < 0 &&
  get(x + 2 * d, y + 1) < 0 &&
  get(x + d, y + 2) < 0;

const clusters = (art: IndexedArt, s: Scan) => {
  const { width: w } = art.raster;
  const { pixels, get, flag } = s;
  let coherent = 0,
    sampled = 0;
  pixels.forEach((rgb, i) => {
    if (rgb < 0) return;
    const x = i % w;
    const y = (i - x) / w;

    const sides = [get(x - 1, y), get(x + 1, y), get(x, y - 1), get(x, y + 1)];
    const corners = [get(x - 1, y - 1), get(x + 1, y - 1), get(x - 1, y + 1), get(x + 1, y + 1)];
    if (sides.some((c) => c >= 0 && c !== rgb && Math.abs(value(c) - value(rgb)) < 8))
      flag('low-contrast', x, y);
    if (art.deliberate(i)) return;
    sampled++;
    if (sides.includes(rgb) || corners.includes(rgb)) coherent++;
    else flag('isolated', x, y);
    // A single cell protruding from a broad edge, not an open line endpoint.
    if (sides.filter((c) => c >= 0).length === 1 && corners.filter((c) => c >= 0).length === 2)
      flag('spike', x, y);
    if (doubled(get, x, y, 1) || doubled(get, x, y, -1)) flag('double-step', x, y);
  });
  return { coherent, sampled };
};

// Estimate silhouette detail lost when the occupied box fits a 16-cell icon.
// Every source cell maps to one preview bin. Minority ink disappears at half coverage.
const readability = (art: IndexedArt, s: Scan) => {
  const { left, top, right, bottom, flag, get } = s;
  if (art.profile === 'tile' || !s.occupied) return 1;
  const { width, height } = art.raster;
  const w = right - left + 1,
    h = bottom - top + 1;
  if (
    Math.abs(left + right + 1 - width) > Math.max(2, w / 4) ||
    Math.abs(top + bottom + 1 - height) > Math.max(2, h / 4)
  )
    flag('off-center', left, top);
  const size = Math.max(w, h);
  if (size <= 16) return 1;
  const bins = new Uint32Array(256);
  const ink = new Uint32Array(256);
  const bin = (x: number, y: number) =>
    Math.floor(((y - top) * 16) / size) * 16 + Math.floor(((x - left) * 16) / size);
  for (let y = top; y <= bottom; y++)
    for (let x = left; x <= right; x++) {
      const k = bin(x, y);
      bins[k]++;
      if (get(x, y) >= 0) ink[k]++;
    }
  let lost = 0;
  s.pixels.forEach((rgb, i) => {
    if (rgb < 0) return;
    const x = i % width,
      y = (i - x) / width;
    const k = bin(x, y);
    if (2 * ink[k]! >= bins[k]!) return;
    lost++;
    if (!art.deliberate(i)) flag('lost-detail', x, y);
  });
  return 1 - lost / s.occupied;
};

export const evaluateSpriteQuality = (
  art: IndexedArt,
  options: { readonly settings?: AshfoxSettingsOverride } = {},
) => {
  const budget = Math.min(
    art.palette.length,
    resolveSettings(options.settings).audit.spriteColorLimit,
  );
  const s = inspect(art, budget);
  const { coherent, sampled } = clusters(art, s);
  const retained = readability(art, s);
  const diagnostics = Array.from(s.findings, ([reason, location]) => ({
    reason,
    ...location,
    hard:
      reason === 'color-budget' ||
      reason === 'undeclared-alpha' ||
      reason === 'outside-palette' ||
      reason === 'empty',
  }));
  const passed = !diagnostics.some((d) => d.hard);
  const score = Math.round(100 * retained * (sampled ? coherent / sampled : 1));
  const grade = gradeForAudit(passed, score, passed);
  return {
    profile: art.profile,
    passed,
    score,
    grade: passed && grade === 'fail' ? ('needs_work' as const) : grade,
    diagnostics,
    occupied: s.occupied,
    bounds: s.occupied ? [s.left, s.top, s.right + 1, s.bottom + 1] : null,
    colors: s.used.size,
    budget,
    minimumRampSeparation: Number.isFinite(art.separation) ? art.separation : null,
    coherence: sampled ? coherent / sampled : 1,
    retained,
  };
};

export type SpriteAuditReport = ReturnType<typeof evaluateSpriteQuality>;
export const formatSpriteGateFailure = (name: string, report: SpriteAuditReport) =>
  'Sprite ' +
  name +
  ' failed: ' +
  report.diagnostics
    .filter((d) => d.hard)
    .map((d) => d.reason + ' at (' + d.x + ',' + d.y + ')')
    .join(', ');
