import { clamp01 } from '@ashfox/internal-contracts';
import { MAX_CONTRIBUTORS, contributors, groupAt, presetTicks, type Sample } from './fields';
import type { NormalizedTerrain, RegionEdit, TerrainWork } from './types';

// At most four endpoints per overlay, plus the domain and drainage.
// Reserve both schedules while replacing the previous one, including the
// samples, sorted events, lookups, intermediate runs and per-set weights.
export function columnScratch(count: number) {
  const n = Math.min(count, MAX_CONTRIBUTORS - 1);
  return 2 * (n * 320 + (4 * n + 2) * (512 + n * (128 + 96 * n)));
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
interface Term {
  previous?: Term;
  end: number;
  factor: number;
  dependencies: number;
  revision: number;
  value: number;
}
interface Part {
  index: number;
  term?: Term;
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
    const part = { index };
    parts.push(part);
    byIndex[index] = part;
    total += samples[index]!.source.weight;
  }
  // At a given fade all surviving sources with the same priority
  // have exactly the same prefix, including its floating-point history.
  const prefixes = new Map<number, Term>();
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
      const w = s.source.weight;
      let term = prefixes.get(w);
      if (term?.end !== end) {
        term = {
          previous: term,
          end,
          factor: w / total,
          dependencies: (term?.dependencies ?? 0) | (1 << end),
          revision: -1,
          value: 0,
        };
        prefixes.set(w, term);
      }
      byIndex[index]!.term = term;
      if (s.fade === samples[end]!.fade) mask ^= 1 << index;
      else next += s.source.weight;
    }
    total = next;
  }
  return parts;
}

interface Fades {
  samples: readonly Sample[];
  work?: TerrainWork;
  revision: number;
  changed: number;
}

function coverage(term: Term, p: Fades): number {
  if (term.revision === p.revision) return term.value;
  if (term.revision !== p.revision - 1 || p.changed & term.dependencies) {
    const { previous, end, factor } = term;
    const fade = p.samples[end]!.fade;
    if (previous) {
      if (previous.revision !== p.revision) p.work?.charge(1);
      term.value = coverage(previous, p) + factor * (fade - p.samples[previous.end]!.fade);
    } else term.value = factor * fade;
  }
  term.revision = p.revision;
  return term.value;
}

export function weightsAt(samples: readonly Sample[], y: number, work?: TerrainWork) {
  const n = samples.length;
  work?.charge(n, 0, 0, n * (640 + 96 * n));
  const mask = samples.reduce(
    (bits, s, i) => (y >= s.low && y < s.high ? bits | (1 << i) : bits),
    0,
  );
  const parts = shares(samples, mask, fadeOrder(samples, work), work);
  work?.charge(parts.length);
  const p = { samples, work, revision: 1, changed: mask };
  let domain = 1;
  const active = parts.map((part) => {
    const weight = coverage(part.term!, p);
    domain -= weight;
    return { ...samples[part.index]!, weight };
  });
  return { active, domain };
}

interface Blend {
  mask: number;
  gaps: number;
  parts?: Part[];
  revision?: number;
  height: number;
}

interface Position extends Fades {
  base: number;
  sea: number;
  order?: Order;
  dirty: number;
  total: number;
  covered: number;
  reach: number;
  surfaceLow: number;
  surfaceHigh: number;
  low: number;
  high: number;
}

function blendHeight(p: Position, blend: Blend) {
  if (!blend.mask) return p.base;
  if (
    blend.revision === p.revision ||
    (blend.revision === p.revision - 1 && !(p.dirty & blend.mask))
  ) {
    blend.revision = p.revision;
    return blend.height;
  }
  const { samples, base, work } = p;
  p.order ??= fadeOrder(samples, work);
  const parts = (blend.parts ??= shares(samples, blend.mask, p.order, work));
  work?.charge(parts.length);
  let height = base,
    loss = 0;
  for (const part of parts) {
    const index = part.index;
    const weight = coverage(part.term!, p);
    const s = samples[index]!;
    loss += s.incision * weight;
    const h = blend.gaps & (1 << index) ? s.gap!.low : s.height;
    height += (h - base) * weight;
  }
  const above = height + loss - p.sea;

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
  let whole = true;
  if (events.size && floor !== undefined) {
    work?.charge(events.size + 2);
    const cuts = [...new Set([floor, ...events.keys(), 32767])].sort((a, b) => {
      work?.charge(1);
      return a - b;
    });
    let bits = reference;
    for (let i = 1; i < cuts.length; i++) {
      const low = cuts[i - 1]!;
      whole &&= Number.isInteger(low);
      bits ^= events.get(low) ?? 0;
      bands.push({ low, high: cuts[i]!, blend: use(bits) });
    }
  }
  return { surface, bands, whole, first: 0 };
}

type Sweep = ReturnType<typeof sweep>;

// Cuts before the first uncertain band form one solid interval. Reuse
// the previous insertion point only while it still brackets the lower bound.
function firstBand(schedule: Sweep, solid: number, work?: TerrainWork) {
  const { bands, first } = schedule;
  const last = bands[first];
  if (last && last.low <= solid && solid < last.high) return first;
  let left = 0,
    right = bands.length;
  while (left < right) {
    work?.charge(1);
    const middle = (left + right) >>> 1;
    if (bands[middle]!.high <= solid) left = middle + 1;
    else right = middle;
  }
  schedule.first = left;
  return left;
}

function layersOf(schedule: Sweep, top: number, p: Position) {
  const { surface, bands, whole } = schedule;

  // Drainage moves all blends by the same integer. Shift both bounds
  // before rounding, just like the exact height at a half-tick tie.
  const shift = top - surfaceTicks(p, surface);
  const solid = Math.round(p.low + shift),
    empty = Math.round(p.high + shift);
  // A fractional face can leave a tick empty even between two solid bands.
  const first = whole ? firstBand(schedule, solid, p.work) : 0;
  const floor = bands[0]!.low;
  let topOnly = first ? bands[first - 1]!.high : undefined;
  const runs: { low: number; high: number }[] = [];
  for (let i = first; i < bands.length && bands[i]!.low < empty; i++) {
    p.work?.charge(1);
    const { low, high: end, blend } = bands[i]!;
    const high = Math.min(end, Math.round(blendHeight(p, blend) + shift));
    if (high <= low) continue;
    if (whole && (low === floor || low === topOnly)) {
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
function include(p: Position, s: Sample) {
  const low = Math.min(0, s.incision),
    high = Math.max(0, s.incision);
  p.low = Math.min(p.low, Math.min(s.height, s.gap?.low ?? s.height) + low);
  p.high = Math.max(p.high, Math.max(s.height, s.gap?.low ?? s.height) + high);
  if (s.source.altitude || s.source.depth) return;
  const w = s.source.weight * s.fade;
  p.total += s.source.weight;
  p.reach = Math.max(p.reach, s.fade);
  p.covered += w;
  p.surfaceLow += w * (s.height + low - p.base);
  p.surfaceHigh += w * (s.height + high - p.base);
}

// Until its fade, each surface source gets at least its priority divided
// by the full denominator. The rest of that interval stays in the hull.
// Beyond the largest fade only the domain remains. The slack exceeds
// roundoff from 15 positive priorities and signed 16-bit tick differences.
function boundSurface(p: Position) {
  const spare = Math.max(0, p.reach * (p.total - 1) - p.covered);
  const slack = 1 / 65536;
  p.surfaceLow = p.base + (p.surfaceLow + spare * (p.low - p.base)) / p.total - slack;
  p.surfaceHigh = p.base + (p.surfaceHigh + spare * (p.high - p.base)) / p.total + slack;
  p.low -= slack;
  p.high += slack;
}

function surfaceTicks(p: Position, surface: Blend) {
  const low = Math.round(p.surfaceLow);
  return Object.is(low, Math.round(p.surfaceHigh)) ? low : Math.round(blendHeight(p, surface));
}

function collect(
  p: Position,
  base: number,
  sources: readonly Sample['source'][],
  x: number,
  z: number,
  seed: number,
) {
  p.revision++;
  p.dirty = base === p.base ? 0 : -1;
  p.changed = 0;
  p.base = p.low = p.high = base;
  p.total = 1;
  p.covered = p.reach = p.surfaceLow = p.surfaceHigh = 0;
  const prior = p.samples;
  let reusable = true;
  p.samples = contributors(sources, x, z, seed, p.work, (s, previous) => {
    const i = previous.length;
    const last = prior[i];
    reusable &&= sameBand(last, s) && (!p.order || ordered(p.order, i, s.fade, previous));
    if (last?.fade !== s.fade) p.changed |= 1 << i;
    if (last?.height !== s.height || last.incision !== s.incision) p.dirty |= 1 << i;
    include(p, s);
  });
  boundSurface(p);
  return reusable && prior.length === p.samples.length;
}

// A schedule and its position belong to one traversal. Only the samples
// from the previous column need to survive while collecting the next.
function layerSampler(sea: number, seed: number, work?: TerrainWork) {
  const p: Position = {
    sea,
    work,
    samples: [],
    base: 0,
    revision: 0,
    changed: 0,
    dirty: 0,
    low: 0,
    high: 0,
    total: 1,
    covered: 0,
    reach: 0,
    surfaceLow: 0,
    surfaceHigh: 0,
  };
  let schedule: Sweep | undefined, priorFloor: number | undefined;
  let priorTop: number | undefined, priorLayers: ReturnType<typeof layersOf>;
  return {
    reset() {
      schedule = undefined;
    },
    surface(
      sources: readonly Sample['source'][],
      base: number,
      x: number,
      z: number,
      floor: number | undefined,
      seaOnly: boolean,
    ) {
      const reusable = collect(p, base, sources, x, z, seed);
      if (!schedule || floor !== priorFloor || !reusable) {
        schedule = sweep(p.samples, floor, work);
        p.order = undefined;
        p.changed = -1;
      }
      p.dirty |= p.changed;
      if (p.dirty) priorTop = undefined;
      priorFloor = floor;
      // Ocean flood only needs a bound when the whole interval agrees.
      if (seaOnly) {
        if (Math.round(p.surfaceHigh) < sea) return Math.round(p.surfaceHigh);
        if (Math.round(p.surfaceLow) >= sea) return Math.round(p.surfaceLow);
      }
      return surfaceTicks(p, schedule.surface);
    },
    layers(top: number) {
      if (!schedule?.bands.length) return;
      if (top !== priorTop) {
        priorLayers = layersOf(schedule, top, p);
        priorTop = top;
      }
      return priorLayers;
    },
  };
}

export function columnHeight(
  x: number,
  z: number,
  seed: number,
  terrain: NormalizedTerrain,
  edits: readonly RegionEdit[],
  step: number,
  work?: TerrainWork,
  sampler?: ReturnType<typeof layerSampler>,
  floor?: number,
  seaOnly = false,
) {
  let height = presetTicks(x, z, seed, terrain, step);
  if (terrain.sourceIndex?.size) {
    const group = groupAt(terrain, x, z);
    const sources = floor === undefined ? group.surface : group.all;
    if (sources.length) {
      const layers = sampler ?? layerSampler(terrain.seaLevelTicks, seed, work);
      height = layers.surface(sources, height, x, z, floor, seaOnly && !edits.length);
    } else sampler?.reset();
  }
  return edits.length ? editHeight(height, x, z, edits) : height;
}

export function columnSampler(
  terrain: NormalizedTerrain,
  seed: number,
  edits: readonly RegionEdit[],
  step: number,
  work?: TerrainWork,
) {
  const sampler = terrain.sourceIndex?.size
    ? layerSampler(terrain.seaLevelTicks, seed, work)
    : undefined;
  return {
    height: (x: number, z: number, floor?: number) =>
      columnHeight(x, z, seed, terrain, edits, step, work, sampler, floor),
    submerged: (x: number, z: number) =>
      columnHeight(x, z, seed, terrain, edits, step, work, sampler, undefined, true) <
      terrain.seaLevelTicks,
    // Read the drained layers before advancing to the next column.
    layers: sampler?.layers,
  };
}
