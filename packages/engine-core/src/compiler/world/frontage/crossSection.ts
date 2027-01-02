/**
 * The one cross-section of a street: its ordered centre line, the horizontal arc length along it,
 * the width at a distance and the signed lateral distance from the line. Every cell a street
 * takes is asked here; the width is rounded to whole cells only there.
 */
import { crossOffsets, forEachCrossCell, forEachRunCell, lieOf, runsOf } from './grid';
import type { Cell2, WalkCell } from './types';

/** Widths at rising distances along a street; one sample for a constant width. */
export interface WidthProfile {
  readonly distance: readonly number[];
  readonly width: readonly number[];
  readonly widest: number;
  readonly narrowest: number;
}
export const widthProfile = (
  width: number | Pick<WidthProfile, 'distance' | 'width'>,
): WidthProfile => {
  const samples = typeof width === 'number' ? { distance: [0], width: [width] } : width;
  const [widest, narrowest] = [Math.max(...samples.width), Math.min(...samples.width)];
  return {
    distance: samples.distance,
    width: samples.width,
    widest,
    narrowest,
  };
};

/** Whole cells across at distance `s`: smooth between the samples, level beyond them. */
export const widthAt = ({ distance, width }: WidthProfile, s: number): number => {
  const next = distance.findIndex((at) => at > s);
  if (next === 0) return width[0]!;
  if (next < 0) return width[width.length - 1]!;
  const t = (s - distance[next - 1]!) / (distance[next]! - distance[next - 1]!);
  return Math.round(width[next - 1]! + (width[next]! - width[next - 1]!) * t * t * (3 - 2 * t));
};

/** A centre line, the distance of each of its cells along it, and the widths of its class. */
export interface Way {
  readonly line: readonly WalkCell[];
  readonly along: readonly number[];
  readonly street: { readonly profile: WidthProfile };
}

/**
 * The distance of each cell of a line, from its end with the lesser x, then z, so that a line
 * walked the other way takes the same cells.
 */
export const arcOf = (line: readonly Cell2[]): number[] => {
  let sum = 0;
  const out = line.map((c, i) => {
    const from = line[i - 1] ?? c;
    return (sum += Math.hypot(c.x - from.x, c.z - from.z));
  });
  const [a, b] = [line[0]!, line[line.length - 1]!];
  return (a.x - b.x || a.z - b.z) > 0 ? out.map((s) => sum - s) : out;
};

/**
 * Visits the cells of a street once each, in the order of its line, each with the line cell
 * nearest it and its index: every run as wide as the profile says at that distance plus `beside`
 * cells on both sides, and a round corner where the line turns.
 */
export const forEachStreetCell = (
  { line, along, street: { profile } }: Way,
  beside: number,
  visit: (x: number, z: number, at: WalkCell, lie: number, index: number) => void,
): void => {
  const across = (s: number) => widthAt(profile, s) + 2 * beside;
  const corner = (i: number, put: (x: number, z: number) => void) => {
    const { x, z } = line[i]!;
    const width = across(along[i]!);
    const { lo, hi } = crossOffsets(width);
    forEachCrossCell(x, z, 0, true, lo, hi, (cx, cz) => {
      if (
        line.length === 1 ||
        Math.hypot(cx - x - (lo + hi) / 2, cz - z - (lo + hi) / 2) < width / 2
      )
        put(cx, cz);
    });
  };
  if (line.length === 1) {
    corner(0, (x, z) => visit(x, z, line[0]!, 0, 0));
    return;
  }
  const cells = new Map<string, { x: number; z: number; at: number; lie: number; off: number }>();
  runsOf(line).forEach(({ first, last, heading }, run) => {
    const lie = lieOf(heading);
    const add = (x: number, z: number, at: number) => {
      const off = (x - line[at]!.x) ** 2 + (z - line[at]!.z) ** 2;
      const key = `${x},${z}`;
      if (off < (cells.get(key)?.off ?? Infinity)) cells.set(key, { x, z, at, lie, off });
    };
    const steps = last - first;
    const widthOn = (step: number) =>
      across(along[first]! + ((along[last]! - along[first]!) * step) / steps);
    const widest = profile.widest + 2 * beside;
    forEachRunCell(line[first]!, heading, steps, widest, widthOn, (x, z, step) =>
      add(x, z, first + step),
    );
    if (run > 0) corner(first, (x, z) => add(x, z, first));
  });
  for (const { x, z, at, lie } of [...cells.values()].sort((a, b) => a.at - b.at))
    visit(x, z, line[at]!, lie, at);
};

/**
 * How far (x, z) lies off the line near cell `index`, to the side (-tz, tx) of its direction of
 * rising distance, negative on the other. Measured to the nearest point, so bends join.
 */
export const lateralOf = (
  { line, along, street: { profile } }: Way,
  index: number,
  x: number,
  z: number,
): number => {
  let near = Infinity;
  let out = 0;
  const first = Math.max(0, index - profile.widest);
  const last = Math.min(line.length - 1, index + profile.widest);
  for (let i = first; i < last; i += 1) {
    const rising = along[i + 1]! > along[i]!;
    const [a, b] = rising ? [line[i]!, line[i + 1]!] : [line[i + 1]!, line[i]!];
    const [tx, tz, px, pz] = [b.x - a.x, b.z - a.z, x - a.x, z - a.z];
    const t = Math.min(1, Math.max(0, (px * tx + pz * tz) / (tx * tx + tz * tz)));
    const distance = Math.hypot(px - t * tx, pz - t * tz);
    if (distance >= near) continue;
    near = distance;
    out = tx * pz - tz * px < 0 ? -distance : distance;
  }
  return out;
};
