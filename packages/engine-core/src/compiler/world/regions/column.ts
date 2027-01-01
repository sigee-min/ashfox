import { clamp01 } from '@ashfox/internal-contracts';
import { MAX_CONTRIBUTORS, contributors, groupAt, presetTicks, type Sample } from './fields';
import type { NormalizedTerrain, RegionEdit, TerrainWork } from './types';

// At most four endpoints per overlay, plus the domain and drainage.
// Reserve both schedules while replacing the previous one, including the
// samples, sorted events, lookups, intermediate runs and per-set weights.
export function columnScratch(count: number) {
  const n = Math.min(count, MAX_CONTRIBUTORS - 1);
  return 2 * (n * 320 + (4 * n + 2) * (512 + n * (128 + 64 * n)));
}

// Only the endpoints move while the fade order (including ties) stays fixed.
// Record adjacent comparisons at the later source so the next contributor
// pass can check that order without sorting again.
function fadeOrder(samples: readonly Sample[], work?: TerrainWork) {
  work?.charge(samples.length * 2);
  const order = samples
    .map((_, i) => i)
    .sort((a, b) => {
      work?.charge(1);
      return samples[a]!.fade - samples[b]!.fade;
    });
  const below: number[] = [],
    above: number[] = [],
    tied: number[] = [];
  for (let i = 1; i < order.length; i++) {
    const a = order[i - 1]!,
      b = order[i]!;
    if (samples[a]!.fade === samples[b]!.fade) tied[b] = a;
    else if (a < b) below[b] = a;
    else above[a] = b;
  }
  return { indices: order, below, above, tied };
}

type Order = ReturnType<typeof fadeOrder>;
interface Part {
  index: number;
  terms: { start: number; end: number; factor: number }[];
  weight: number;
}

// Priority denominators depend only on the surviving set. Walk low bits
// first for both the denominator and the eventual height sum.
function shares(samples: readonly Sample[], mask: number, order: Order, work?: TerrainWork) {
  const parts: Part[] = [];
  const byIndex: Part[] = [];
  let total = 1;
  for (let bits = mask; bits; bits &= bits - 1) {
    work?.charge(1);
    const index = 31 - Math.clz32(bits & -bits);
    const part = { index, terms: [], weight: 0 };
    parts.push(part);
    byIndex[index] = part;
    total += samples[index]!.source.weight;
  }
  let start = -1;
  for (const end of order.indices) {
    if (!mask) break;
    work?.charge(1);
    if (!(mask & (1 << end))) continue;
    // Accumulate the next denominator in the same source order while
    // assigning this interval. Subtracting weights would round differently.
    let next = 1;
    for (let bits = mask; bits; bits &= bits - 1) {
      work?.charge(1);
      const index = 31 - Math.clz32(bits & -bits);
      const s = samples[index]!;
      byIndex[index]!.terms.push({
        start,
        end,
        factor: s.source.weight / total,
      });
      if (s.fade === samples[end]!.fade) mask ^= 1 << index;
      else next += s.source.weight;
    }
    total = next;
    start = end;
  }
  return parts;
}

function coverage(part: Part, samples: readonly Sample[], work?: TerrainWork) {
  const first = part.terms[0]!;
  let weight = first.factor * samples[first.end]!.fade;
  for (let i = 1; i < part.terms.length; i++) {
    work?.charge(1);
    const { start, end, factor } = part.terms[i]!;
    weight += factor * (samples[end]!.fade - samples[start]!.fade);
  }
  return weight;
}

export function weightsAt(samples: readonly Sample[], y: number, work?: TerrainWork) {
  const n = samples.length;
  work?.charge(n, 0, 0, n * (640 + 64 * n));
  const mask = samples.reduce(
    (bits, s, i) => (y >= s.low && y < s.high ? bits | (1 << i) : bits),
    0,
  );
  const parts = shares(samples, mask, fadeOrder(samples, work), work);
  work?.charge(parts.length);
  let domain = 1;
  const active = parts.map((part) => {
    const weight = coverage(part, samples, work);
    domain -= weight;
    return { ...samples[part.index]!, weight };
  });
  return { active, domain };
}

interface Blend {
  mask: number;
  gaps: number;
  parts?: Part[];
  weights?: number;
  revision?: number;
  height: number;
}

interface Position {
  base: number;
  samples: readonly Sample[];
  sea: number;
  work?: TerrainWork;
  order?: Order;
  weights: number;
  revision: number;
  low: number;
  high: number;
}

function blendHeight(p: Position, blend: Blend) {
  if (!blend.mask) return p.base;
  if (blend.revision === p.revision) return blend.height;
  const { samples, base, work } = p;
  p.order ??= fadeOrder(samples, work);
  const parts = (blend.parts ??= shares(samples, blend.mask, p.order, work));
  work?.charge(parts.length);
  let height = base,
    loss = 0;
  for (const part of parts) {
    if (blend.weights !== p.weights) part.weight = coverage(part, samples, work);
    const { index, weight } = part;
    const s = samples[index]!;
    loss += s.incision * weight;
    const h = blend.gaps & (1 << index) ? s.gap!.low : s.height;
    height += (h - base) * weight;
  }
  const above = height + loss - p.sea;
  blend.weights = p.weights;
  blend.revision = p.revision;
  blend.height = height + loss * (1 - clamp01(above / Math.max(1, Math.abs(loss) * 2)));
  return blend.height;
}

// A band and its clipped gap each toggle one bit at either end.
// There are at most fifteen samples, so both masks fit in one word.
function sweep(samples: readonly Sample[], floor: number | undefined, work?: TerrainWork) {
  work?.charge(samples.length);
  const events = new Map<number, number>();
  let reference = 0;
  function interval(low: number, high: number, bit: number) {
    if (floor === undefined) return;
    low = Math.max(floor, low);
    high = Math.min(32767, high);
    if (low >= high) return;
    work?.charge(2);
    events.set(low, (events.get(low) ?? 0) ^ bit);
    events.set(high, (events.get(high) ?? 0) ^ bit);
  }
  for (const [i, s] of samples.entries()) {
    const bit = 1 << i;
    if (!s.source.altitude && !s.source.depth) reference |= bit;
    else interval(s.low, s.high, bit);
    if (s.gap) interval(Math.max(s.low, s.gap.low), Math.min(s.high, s.gap.high), bit << 16);
  }
  const blends = new Map<number, Blend>();
  function use(bits: number) {
    let blend = blends.get(bits);
    if (!blend) {
      blend = { mask: bits & 65535, gaps: bits >>> 16, height: 0 };
      blends.set(bits, blend);
    }
    return blend;
  }
  const surface = use(reference);
  const bands = [];
  if (events.size && floor !== undefined) {
    work?.charge(events.size + 2);
    const cuts = [...new Set([floor, ...events.keys(), 32767])].sort((a, b) => {
      work?.charge(1);
      return a - b;
    });
    let bits = reference;
    for (let i = 1; i < cuts.length; i++) {
      const low = cuts[i - 1]!;
      bits ^= events.get(low) ?? 0;
      bands.push({ low, high: cuts[i]!, blend: use(bits) });
    }
  }
  return { surface, bands };
}

type Sweep = ReturnType<typeof sweep>;

function layersOf({ surface, bands }: Sweep, top: number, p: Position) {
  if (!bands.length) return;

  // Drainage moves all blends by the same integer. Shift both bounds
  // before rounding, just like the exact height at a half-tick tie.
  const shift = top - Math.round(blendHeight(p, surface));
  const solid = Math.round(p.low + shift),
    empty = Math.round(p.high + shift);
  let topOnly: number | undefined;
  const floor = bands[0]!.low;
  const runs: { low: number; high: number }[] = [];
  for (const band of bands) {
    p.work?.charge(1);
    const { low } = band;
    if (low >= empty) break;
    const high =
      band.high <= solid
        ? band.high
        : Math.min(band.high, Math.round(blendHeight(p, band.blend) + shift));
    if (high <= low) continue;
    if (low === floor || low === topOnly) {
      topOnly = high;
      continue;
    }
    if (topOnly !== undefined) {
      runs.push({ low: floor, high: topOnly });
      topOnly = undefined;
    }
    const last = runs.at(-1);
    if (last?.high === low && Number.isInteger(low)) last.high = high;
    else runs.push({ low, high });
  }
  return topOnly ?? runs;
}

function sameBand(p: Sample | undefined, s: Sample) {
  return (
    p?.source === s.source &&
    p.low === s.low &&
    p.high === s.high &&
    p.gap?.low === s.gap?.low &&
    p.gap?.high === s.gap?.high
  );
}

function ordered(order: Order, i: number, fade: number, samples: readonly Sample[]) {
  const { below, above, tied } = order;
  return (
    (below[i] === undefined || samples[below[i]!]!.fade < fade) &&
    (above[i] === undefined || samples[above[i]!]!.fade > fade) &&
    (tied[i] === undefined || samples[tied[i]!]!.fade === fade)
  );
}

function editHeight(height: number, x: number, z: number, edits: readonly RegionEdit[]) {
  for (const e of edits) {
    if (e.deltaTicks === 0) continue;
    const dist = Math.max(Math.abs(x - e.x), Math.abs(z - e.z));
    if (dist <= e.radiusBlocks)
      height += Math.trunc((e.deltaTicks * (e.radiusBlocks + 1 - dist)) / (e.radiusBlocks + 1));
  }
  return height;
}

// Each fade interval divides its width among positive priorities plus the
// domain. The widths sum to at most one. Shore correction restores a fraction
// of the weighted incisions, so include both endpoints for each gap and crest.
// A tick of slack covers floating error (15 sources, signed tick magnitudes).
function include(p: Position, s: Sample) {
  const low = Math.min(s.height, s.gap?.low ?? s.height);
  const high = Math.max(s.height, s.gap?.low ?? s.height);
  p.low = Math.min(p.low, low + Math.min(0, s.incision) - 1);
  p.high = Math.max(p.high, high + Math.max(0, s.incision) + 1);
}

function collect(
  p: Position,
  prior: Position | undefined,
  sources: readonly Sample['source'][],
  x: number,
  z: number,
  seed: number,
) {
  let reusable = true,
    weights = true,
    heights = p.base === prior?.base;
  p.samples = contributors(sources, x, z, seed, p.work, (s, previous) => {
    const i = previous.length;
    const last = prior?.samples[i];
    reusable &&= sameBand(last, s) && (!p.order || ordered(p.order, i, s.fade, previous));
    weights &&= last?.fade === s.fade;
    heights &&= last?.height === s.height && last.incision === s.incision;
    include(p, s);
  });
  return { reusable, weights, heights };
}

function submerged(p: Position, edits: readonly RegionEdit[], height: () => number) {
  if (!edits.length) {
    if (p.high < p.sea) return true;
    if (p.low >= p.sea) return false;
  }
  return height() < p.sea;
}

// Keep one schedule in the sampler. A blend may be skipped for several
// columns, so compare its own weight and height revisions on the next use.
export function columnSampler(
  terrain: NormalizedTerrain,
  seed: number,
  edits: readonly RegionEdit[],
  step: number,
  work?: TerrainWork,
) {
  let prior: Position | undefined, priorFloor: number | undefined;
  let schedule: Sweep | undefined;
  let priorTop: number | undefined, priorLayers: ReturnType<typeof layersOf>;
  return (x: number, z: number, floor?: number) => {
    const base = presetTicks(x, z, seed, terrain, step);
    const group = groupAt(terrain, x, z);
    const p: Position = {
      base,
      samples: [],
      sea: terrain.seaLevelTicks,
      work,
      order: prior?.order,
      weights: prior?.weights ?? 0,
      revision: prior?.revision ?? 0,
      low: base - 1,
      high: base + 1,
    };
    const match = collect(p, prior, floor === undefined ? group.surface : group.all, x, z, seed);
    let weights = match.weights;
    if (
      !schedule ||
      floor !== priorFloor ||
      !match.reusable ||
      p.samples.length !== prior?.samples.length
    ) {
      schedule = sweep(p.samples, floor, work);
      p.order = undefined;
      weights = false;
    }
    if (!weights) p.weights++;
    if (!weights || !match.heights) {
      p.revision++;
      priorTop = undefined;
    }
    prior = p;
    priorFloor = floor;
    const current = schedule;
    const height = () => editHeight(Math.round(blendHeight(p, current.surface)), x, z, edits);
    return {
      get height() {
        return height();
      },
      submerged: () => submerged(p, edits, height),
      layers: (top: number) => {
        if (top !== priorTop) {
          priorLayers = layersOf(current, top, p);
          priorTop = top;
        }
        return priorLayers;
      },
    };
  };
}
