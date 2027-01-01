import { clamp01 } from '@ashfox/internal-contracts';
import { MAX_CONTRIBUTORS, contributors, groupAt, presetTicks, type Sample } from './fields';
import type { NormalizedTerrain, RegionEdit, TerrainWork } from './types';

// At most four endpoints per overlay, plus the domain and drainage.
// Reserve both schedules while replacing the previous one, including the
// samples, sorted events, lookups, intermediate runs and per-set weights.
export function columnScratch(count: number) {
  const n = Math.min(count, MAX_CONTRIBUTORS - 1);
  return 2 * (n * 192 + (4 * n + 2) * (512 + 64 * n));
}

interface Share {
  index: number;
  weight: number;
}

// Low bits name sample positions, never preset ids. Iterate least bit first
// so both the denominator and the final sum keep the authored order.
function shares(samples: readonly Sample[], mask: number, work?: TerrainWork) {
  const parts: Share[] = [];
  const fades = new Set<number>();
  while (mask) {
    work?.charge(1);
    const index = 31 - Math.clz32(mask & -mask);
    parts.push({ index, weight: 0 });
    fades.add(samples[index]!.fade);
    mask &= mask - 1;
  }
  let start = 0;
  for (const end of [...fades].sort((a, b) => {
    work?.charge(1);
    return a - b;
  })) {
    work?.charge(parts.length);
    let total = 1;
    for (const { index } of parts) {
      const s = samples[index]!;
      if (s.fade >= end) total += s.source.weight;
    }
    for (const part of parts) {
      const s = samples[part.index]!;
      if (s.fade >= end) part.weight += (s.source.weight / total) * (end - start);
    }
    start = end;
  }
  return parts;
}

export function weightsAt(samples: readonly Sample[], y: number, work?: TerrainWork) {
  work?.charge(samples.length, 0, 0, samples.length * 512);
  const mask = samples.reduce(
    (bits, s, i) => (y >= s.low && y < s.high ? bits | (1 << i) : bits),
    0,
  );
  const active = shares(samples, mask, work).map(({ index, weight }) => ({
    ...samples[index]!,
    weight,
  }));
  return { active, domain: active.reduce((rest, s) => rest - s.weight, 1) };
}

interface Blend {
  mask: number;
  gaps: number;
  parts: Share[];
  height: number;
}

function blendHeight(
  base: number,
  samples: readonly Sample[],
  sea: number,
  blend: Blend,
  work?: TerrainWork,
) {
  work?.charge(blend.parts.length);
  let height = base,
    loss = 0;
  for (const { index, weight } of blend.parts) {
    const s = samples[index]!;
    loss += s.incision * weight;
    const h = blend.gaps & (1 << index) ? s.gap!.low : s.height;
    height += (h - base) * weight;
  }
  const above = height + loss - sea;
  return height + loss * (1 - clamp01(above / Math.max(1, Math.abs(loss) * 2)));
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
      blend = { mask: bits & 65535, gaps: bits >>> 16, parts: [], height: 0 };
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
  return { surface, bands, blends };
}

type Sweep = ReturnType<typeof sweep>;

function layersOf({ surface, bands }: Sweep, top: number, work?: TerrainWork) {
  if (!bands.length) return;
  work?.charge(bands.length);
  const shift = top - Math.round(surface.height);
  let topOnly: number | undefined;
  const floor = bands[0]!.low;
  const runs: { low: number; high: number }[] = [];
  for (const band of bands) {
    const { low } = band;
    const high = Math.min(band.high, Math.round(band.blend.height + shift));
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

// Keep only the previous column's schedule. A changed height or incision
// invalidates the sums even when the fade weights and endpoints still match.
export function columnSampler(
  terrain: NormalizedTerrain,
  seed: number,
  edits: readonly RegionEdit[],
  step: number,
  work?: TerrainWork,
) {
  let previous: readonly Sample[] = [];
  let schedule: Sweep | undefined;
  let priorFloor: number | undefined, priorBase: number | undefined;
  let priorTop: number | undefined, priorLayers: ReturnType<typeof layersOf>;
  return (x: number, z: number, floor?: number) => {
    const base = presetTicks(x, z, seed, terrain, step);
    const group = groupAt(terrain, x, z);
    let geometry = floor === priorFloor,
      weights = true,
      heights = base === priorBase;
    const samples = contributors(
      floor === undefined ? group.surface : group.all,
      x,
      z,
      seed,
      work,
      (s, i) => {
        const p = previous[i];
        geometry &&=
          p?.source === s.source &&
          p.low === s.low &&
          p.high === s.high &&
          p.gap?.low === s.gap?.low &&
          p.gap?.high === s.gap?.high;
        weights &&= p?.fade === s.fade;
        heights &&= p?.height === s.height && p.incision === s.incision;
      },
    );
    if (!schedule || !geometry || samples.length !== previous.length) {
      schedule = sweep(samples, floor, work);
      weights = false;
    }
    if (!weights || !heights) {
      priorTop = undefined;
      for (const blend of schedule.blends.values()) {
        if (!weights) blend.parts = shares(samples, blend.mask, work);
        blend.height = blendHeight(base, samples, terrain.seaLevelTicks, blend, work);
      }
    }
    priorBase = base;
    priorFloor = floor;
    previous = samples;
    let height = Math.round(schedule.surface.height);
    for (const e of edits) {
      if (e.deltaTicks === 0) continue;
      const dist = Math.max(Math.abs(x - e.x), Math.abs(z - e.z));
      if (dist <= e.radiusBlocks)
        height += Math.trunc((e.deltaTicks * (e.radiusBlocks + 1 - dist)) / (e.radiusBlocks + 1));
    }
    const current = schedule;
    return {
      height,
      layers: (top: number) => {
        if (top !== priorTop) {
          priorLayers = layersOf(current, top, work);
          priorTop = top;
        }
        return priorLayers;
      },
    };
  };
}
