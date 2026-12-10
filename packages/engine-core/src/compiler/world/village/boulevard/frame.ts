import { sampleGridBilinear } from '../../noise';
import type { BoulevardGradeSample, BoulevardTerrainInput } from './contract';
import { CIVIL_REGIME_PROFILES } from '../regime';

/** Station frame of a straight boulevard: origin, unit axis, right-hand normal and length. */
export interface AxisFrame {
  readonly from: readonly [number, number];
  readonly axis: readonly [number, number];
  readonly right: readonly [number, number];
  readonly length: number;
}

const GRADE_SAMPLE_STEP = 4.0;

export const worldPoint = (
  frame: AxisFrame,
  station: number,
  lateral: number,
): readonly [number, number] => [
  frame.from[0] + frame.axis[0] * station + frame.right[0] * lateral,
  frame.from[1] + frame.axis[1] * station + frame.right[1] * lateral,
];

export const stripQuad = (
  frame: AxisFrame,
  s0: number,
  s1: number,
  l0: number,
  l1: number,
): readonly (readonly [number, number])[] => [
  worldPoint(frame, s0, l0),
  worldPoint(frame, s1, l0),
  worldPoint(frame, s1, l1),
  worldPoint(frame, s0, l1),
];

export const buildAxisFrame = (
  from: readonly [number, number],
  to: readonly [number, number],
): AxisFrame => {
  const dx = to[0] - from[0];
  const dz = to[1] - from[1];
  const length = Math.hypot(dx, dz);
  const axis: readonly [number, number] = [dx / length, dz / length];
  return { from, axis, right: [-axis[1], axis[0]], length };
};

export const buildGradeProfile = (
  frame: AxisFrame,
  terrain: BoulevardTerrainInput,
): readonly BoulevardGradeSample[] => {
  const maxSlope = CIVIL_REGIME_PROFILES.modern_urban.maxRoadSlope;
  const minY = terrain.seaLevel + 0.5;
  const steps = Math.max(1, Math.ceil(frame.length / GRADE_SAMPLE_STEP));
  const raw: { station: number; y: number }[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const station = (frame.length * i) / steps;
    const [wx, wz] = worldPoint(frame, station, 0);
    const sampled = sampleGridBilinear(terrain.heights, terrain.gridSize, terrain.size, wx, wz);
    raw.push({ station, y: Math.max(minY, sampled) });
  }
  for (let i = 1; i < raw.length; i += 1) {
    const ds = raw[i]!.station - raw[i - 1]!.station;
    const dy = raw[i]!.y - raw[i - 1]!.y;
    const limit = maxSlope * ds;
    if (Math.abs(dy) > limit) raw[i]!.y = raw[i - 1]!.y + Math.sign(dy) * limit;
  }
  for (let i = raw.length - 2; i >= 0; i -= 1) {
    const ds = raw[i + 1]!.station - raw[i]!.station;
    const dy = raw[i]!.y - raw[i + 1]!.y;
    const limit = maxSlope * ds;
    if (Math.abs(dy) > limit) raw[i]!.y = raw[i + 1]!.y + Math.sign(dy) * limit;
  }
  return raw;
};

/** Linearly interpolates the graded centerline elevation at `station` along the boulevard. */
export const sampleBoulevardGradeY = (
  profile: readonly BoulevardGradeSample[],
  station: number,
): number => {
  if (profile.length === 0) return 0;
  if (station <= profile[0]!.station) return profile[0]!.y;
  const last = profile[profile.length - 1]!;
  if (station >= last.station) return last.y;
  const span = last.station - profile[0]!.station;
  const approxIdx = Math.min(
    profile.length - 2,
    Math.max(
      0,
      Math.floor(((station - profile[0]!.station) / Math.max(1e-6, span)) * (profile.length - 1)),
    ),
  );
  const a = profile[approxIdx]!;
  const b = profile[approxIdx + 1]!;
  const t = (station - a.station) / Math.max(1e-6, b.station - a.station);
  return a.y + (b.y - a.y) * Math.max(0, Math.min(1, t));
};
