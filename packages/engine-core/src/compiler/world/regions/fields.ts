import { fbm2d } from '../../../math/noise';
import type { NormalizedTerrain, TerrainSource } from './types';

const NOISE_SCALE = 1 / 128;
/**
 * Pure point-evaluated base ground elevation in integer half-block ticks. Where the columns drawn
 * stand `step` blocks apart, noise with a lattice finer than two steps is left out.
 */
const presetTicks = (
  x: number,
  z: number,
  seed: number,
  terrain: NormalizedTerrain,
  step = 1,
): number => {
  let h = terrain.baseElevationTicks;
  if (terrain.reliefTicks > 0) {
    const scale = terrain.blockMeters * NOISE_SCALE;
    const shown = { maxFrequency: 1 / (2 * step * scale) };
    const relief = fbm2d(x * scale, z * scale, seed, 3, undefined, undefined, shown);
    h += Math.round(relief * terrain.reliefTicks);
  }
  for (const lf of terrain.landforms) {
    const dist = Math.hypot(x - lf.x, z - lf.z);
    if (dist >= lf.radiusBlocks) continue;
    const t = 1 - dist / lf.radiusBlocks;
    const mag = Math.round(lf.deltaTicks * t * t * (3 - 2 * t));
    h += lf.kind === 'basin' ? -mag : mag;
  }
  return h;
};
// The axis is a shared polyline sampled from the source spline at resolution time.
// Project onto its nearest segment, keeping the earlier segment on exact ties.
function profile({ axis }: TerrainSource, x: number, z: number) {
  let nearest = Infinity,
    delta = 0;
  for (let i = 1; i < axis.length; i++) {
    const a = axis[i - 1]!,
      b = axis[i]!,
      dx = b.x - a.x,
      dz = b.z - a.z;
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz)));
    const distance = Math.hypot(x - a.x - dx * t, z - a.z - dz * t);
    if (distance >= nearest) continue;
    nearest = distance;
    const radius = a.radius + (b.radius - a.radius) * t;
    const strength = Math.max(0, 1 - distance / radius);
    delta =
      (a.relief + (b.relief - a.relief) * t) *
      strength ** (a.falloff + (b.falloff - a.falloff) * t);
  }
  return delta;
}

function elevation(s: TerrainSource, x: number, z: number, seed: number) {
  const raw = (u: number, v: number) =>
    presetTicks(u, v, seed, s.preset) + profile(s, u - s.x, v - s.z);
  let h = raw(x, z);
  if (s.erosion) {
    const average = (raw(x - 1, z) + raw(x + 1, z) + raw(x, z - 1) + raw(x, z + 1)) / 4;
    h += (average - h) * s.erosion;
  }
  if (s.terrace) h = s.phase + Math.floor((h - s.phase) / s.terrace) * s.terrace;
  return h;
}

function influence(s: TerrainSource, x: number, z: number, seed: number) {
  const edge = Math.min(x - s.minX + 0.5, s.maxX - x - 0.5, z - s.minZ + 0.5, s.maxZ - z - 0.5);
  if (edge <= 0 || !s.weight) return 0;
  if (s.climate) {
    const value = 50 + 50 * fbm2d(x / 96, z / 96, seed ^ 0x34d2, 3);
    if (value < s.climate[0] || value >= s.climate[1]) return 0;
  }
  const t = s.transition ? Math.min(1, edge / s.transition) : 1;
  return s.weight * t * t * (3 - 2 * t);
}

export function contributors(
  sources: readonly TerrainSource[],
  x: number,
  z: number,
  seed: number,
) {
  const samples = [];
  for (const source of sources) {
    const weight = influence(source, x, z, seed);
    if (!weight) continue;
    const height = elevation(source, x, z, seed);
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
    if (low < high) samples.push({ source, weight, height, low, high });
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
  const total = active.reduce((sum, s) => sum + s.weight, 1);
  return { domain: 1 / total, active: active.map((s) => ({ ...s, weight: s.weight / total })) };
}

// Density is height minus sample elevation. Subtract the domain before mixing
// so identical sources preserve the exact base even on a rounding boundary.
export function blendHeight(base: number, samples: readonly Sample[], y?: number) {
  const { active } = weightsAt(samples, y);
  return active.reduce((h, s) => h + (s.height - base) * s.weight, base);
}

export function fieldHeight(
  x: number,
  z: number,
  seed: number,
  terrain: NormalizedTerrain,
  step: number,
) {
  const base = presetTicks(x, z, seed, terrain, step);
  if (!terrain.sources?.length) return base;
  return blendHeight(base, contributors(terrain.sources, x, z, seed));
}
