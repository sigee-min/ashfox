import { worldBlockHash } from '../../../math/blockHash';
import { projectSegment } from '../../../math/terrainAxis';
import { fbm2d } from '../../../math/noise';
import type { NormalizedTerrain, TerrainSource } from './types';

const CLIMATE_PERIOD = 96;
const NOISE_SCALE = 1 / 128;
/**
 * Pure point-evaluated base ground elevation in integer half-block ticks. Where the columns drawn
 * stand `step` blocks apart, noise with a lattice finer than two steps is left out.
 */
const substrate = (x: number, z: number, seed: number, terrain: NormalizedTerrain, step = 1) => {
  let h = terrain.baseElevationTicks;
  let resistance = 0;
  if (terrain.reliefTicks > 0) {
    const scale = terrain.blockMeters * NOISE_SCALE;
    const shown = { maxFrequency: 1 / (2 * step * scale) };
    const relief = fbm2d(x * scale, z * scale, seed, 3, undefined, undefined, shown);
    h += Math.round(relief * terrain.reliefTicks);
  }
  for (const lf of terrain.landforms) {
    const dx = x - lf.x,
      dz = z - lf.z;
    if (Math.abs(dx) >= lf.radiusBlocks || Math.abs(dz) >= lf.radiusBlocks) continue;
    const dist = Math.hypot(dx, dz);
    if (dist >= lf.radiusBlocks) continue;
    const t = 1 - dist / lf.radiusBlocks;
    const weight = t * t * (3 - 2 * t);
    resistance = Math.max(resistance, weight);
    const mag = Math.round(lf.deltaTicks * weight);
    h += lf.kind === 'basin' ? -mag : mag;
  }
  return { bedrock: h, resistance };
};

export const presetTicks = (
  x: number,
  z: number,
  seed: number,
  terrain: NormalizedTerrain,
  step = 1,
) => substrate(x, z, seed, terrain, step).bedrock;

interface Geology {
  readonly bedrock: number;
  readonly sediment: number;
  readonly hardness: number;
  readonly exposed: boolean;
  readonly joint: boolean;
}

const surface = (cell: Geology) => cell.bedrock + cell.sediment;

// The axis is sampled once at resolution. Keep the earlier segment on ties.
function sectionAt({ profile: { axis }, x, z }: TerrainSource, wx: number, wz: number) {
  let distance = Infinity,
    index = 0,
    t = 0;
  for (let i = 1; i < axis.length; i++) {
    const hit = projectSegment(axis[i - 1]!, axis[i]!, wx - x, wz - z);
    if (hit.distance >= distance) continue;
    distance = hit.distance;
    index = i;
    t = hit.t;
  }
  const a = axis[index - 1]!,
    b = axis[index]!;
  const mix = (key: keyof typeof a) => a[key] + (b[key] - a[key]) * t;
  return {
    distance,
    radius: mix('radius'),
    relief: mix('relief'),
    falloff: mix('falloff'),
    x: Math.round(x + mix('x')),
    z: Math.round(z + mix('z')),
  };
}

function geology(s: TerrainSource, x: number, z: number, seed: number): Geology {
  const { bedrock: base, resistance: radial } = substrate(x, z, seed, s.preset);
  const { coverTicks, resistance, section } = s.profile;
  const cut = s.profile.axis.length ? sectionAt(s, x, z) : undefined;
  if (section === 'canyon' && cut) {
    // A fracture retreats a column, a resistant spur projects one. Use the
    // foot on the axis so successive cells across a wall take the same offset.
    const fault = worldBlockHash(cut.x, 0, cut.z, seed) % 23;
    const inset = cut.radius - cut.distance + (fault === 0 ? 1 : fault === 1 ? -1 : 0);
    const exposed = Math.abs(inset) <= 2;
    if (inset > 0) {
      // Fallen blocks already resting on the floor thin out away from the toe.
      const sediment = Math.min(-cut.relief, Math.max(0, Math.ceil(3 - inset)));
      return { bedrock: base + cut.relief, sediment, hardness: resistance, exposed, joint: false };
    }
    const hardness = fault === 1 ? resistance : (worldBlockHash(x, 0, z, seed) % 3) / 2;
    const sediment = coverTicks * (1 - hardness);
    return { bedrock: base - sediment, sediment, hardness, exposed, joint: exposed && fault === 0 };
  }
  const strength = cut ? Math.max(0, 1 - cut.distance / cut.radius) ** cut.falloff : 0;
  const hardness = resistance * Math.max(radial, strength);
  const sediment = coverTicks * (1 - hardness);
  return {
    bedrock: base + (cut?.relief ?? 0) * strength - sediment,
    sediment,
    hardness,
    exposed: false,
    joint: false,
  };
}

const neighbours = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

// One simultaneous step. Each edge reserves at most one quarter of its
// donor's cover and one eighth of the excess drop. Even four incoming
// transfers cannot overshoot the highest donor. The halo is one cell.
function weather(s: TerrainSource, x: number, z: number, seed: number) {
  const cell = geology(s, x, z, seed);
  if (!s.profile.erosion) return cell;
  let net = 0;
  for (const [dx, dz] of neighbours) {
    const u = x + dx,
      v = z + dz;
    if (!influence(s, u, v, seed)) continue;
    const other = geology(s, u, v, seed);
    const drop = surface(cell) - surface(other);
    const excess = Math.abs(drop) - s.profile.reposeTicks;
    if (excess <= 0) continue;
    const donor = drop > 0 ? cell : other;
    const amount =
      s.profile.erosion * Math.min(donor.sediment / 4, (excess * (1 - donor.hardness)) / 8);
    net -= Math.sign(drop) * amount;
  }
  return { ...cell, sediment: cell.sediment + net };
}

function influence(s: TerrainSource, x: number, z: number, seed: number) {
  const dx = Math.min(x - s.minX + 0.5, s.maxX - x - 0.5);
  const dz = Math.min(z - s.minZ + 0.5, s.maxZ - z - 0.5);
  if (dx <= 0 || dz <= 0 || !s.weight) return 0;
  let margin = Infinity;
  if (s.climate) {
    const value = 50 + 50 * fbm2d(x / CLIMATE_PERIOD, z / CLIMATE_PERIOD, seed ^ 0x34d2, 3);
    const [low, high] = s.climate;
    if (value < low || value >= high) return 0;
    // Convert climate units to blocks at the field's base wavelength.
    margin =
      (Math.min(low ? value - low : Infinity, high < 100 ? high - value : Infinity) *
        CLIMATE_PERIOD) /
      100;
  }
  const width = s.transition;
  if (!width || Math.min(dx, dz, margin) >= width) return 1;
  // Warp the interior only. Both endpoints stay fixed, including at tile corners.
  const warp = fbm2d(x / width, z / width, seed ^ 0x7ab1, 3);
  const fade = (distance: number) => {
    const u = Math.min(1, distance / width);
    const t = u + warp * u * (1 - u);
    return t * t * (3 - 2 * t);
  };
  return fade(dx) * fade(dz) * fade(margin);
}

export function contributors(
  sources: readonly TerrainSource[],
  x: number,
  z: number,
  seed: number,
) {
  const samples = [];
  for (const source of sources) {
    const fade = influence(source, x, z, seed);
    if (!fade) continue;
    const cell = weather(source, x, z, seed);
    const { terrace, phase } = source;
    const raw = surface(cell);
    const height = terrace ? phase + Math.floor((raw - phase) / terrace) * terrace : raw;
    // Depth grows down. At cell centres [near, far) in depth becomes
    // (height - far, height - near] in altitude. Keep density continuous.
    const low = Math.max(
      source.altitude?.[0] ?? -Infinity,
      source.depth ? Math.floor(height - source.depth[1] + 0.5) : -Infinity,
    );
    const high = Math.min(
      source.altitude?.[1] ?? Infinity,
      source.depth ? Math.floor(height - source.depth[0] + 0.5) : Infinity,
    );
    if (low < high)
      samples.push({ source, fade, height, low, high, exposed: cell.exposed, joint: cell.joint });
  }
  return samples;
}

type Sample = ReturnType<typeof contributors>[number];

// The domain contributes one unit everywhere. Unbounded surface contributors
// determine drainage. Vertical bands enter only at a specified cell centre.
export function weightsAt(samples: readonly Sample[], y?: number) {
  const active = samples.filter((s) =>
    y === undefined ? !s.source.altitude && !s.source.depth : y >= s.low && y < s.high,
  );
  // Each fade covers [0, fade] of the sample. Normalize full priority weights
  // within each overlap before applying its coverage. A source entering at zero
  // must not take weight from an existing neighbour along its entire rectangle.
  const shares = active.map((s) => ({ ...s, weight: 0 }));
  let start = 0;
  for (const end of active.map((s) => s.fade).sort((a, b) => a - b)) {
    if (end === start) continue;
    let total = 1;
    for (const s of active) if (s.fade >= end) total += s.source.weight;
    for (const s of shares)
      if (s.fade >= end) s.weight += (s.source.weight / total) * (end - start);
    start = end;
  }
  return {
    domain: shares.reduce((rest, s) => rest - s.weight, 1),
    active: shares,
  };
}

// Density is height minus sample elevation. Subtract the domain before mixing
// so identical sources preserve the exact base even on a rounding boundary.
export function blendHeight(base: number, samples: readonly Sample[], y?: number) {
  const { active } = weightsAt(samples, y);
  return active.reduce((h, s) => h + (s.height - base) * s.weight, base);
}
