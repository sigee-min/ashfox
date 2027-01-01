/**
 * Ownership: rock ledges on steep dry ground, cut from the blended surface (#5222).
 * Guarantees: a function of world column, seed and original surface alone; nothing changes at or
 * below the slope threshold, and no column moves further than the declared relief. Ground within
 * that relief of a declared fill or cut is left alone.
 */
import { clamp, clamp01 } from '@ashfox/internal-contracts';
import { valueNoise2d } from '../../../math/noise';
import { hashCoords } from './coords';
import type { Outcrop, TerrainWork } from './types';

const noise = (x: number, z: number, period: number, seed: number) =>
  valueNoise2d(x / period, z / period, seed, { signed: true });

/** The rock mass that a column belongs to: a warped cell of a jittered grid. */
export function massAt(mass: number, seed: number, x: number, z: number) {
  const u = x + 0.3 * mass * noise(x, z, mass / 2, seed ^ 0x6c1);
  const v = z + 0.3 * mass * noise(x, z, mass / 2, seed ^ 0x2e7);
  const i = Math.floor(u / mass),
    j = Math.floor(v / mass);
  let best = { x: 0, z: 0, hash: 0 },
    near = Infinity;
  for (let b = j - 1; b <= j + 1; b++)
    for (let a = i - 1; a <= i + 1; a++) {
      const hash = hashCoords(seed, a, b, 0x517);
      const p = (a + 0.15 + (0.7 * (hash & 255)) / 255) * mass;
      const q = (b + 0.15 + (0.7 * ((hash >>> 8) & 255)) / 255) * mass;
      const distance = (u - p) ** 2 + (v - q) ** 2;
      if (distance >= near) continue;
      near = distance;
      best = { x: Math.floor(p), z: Math.floor(q), hash };
    }
  return best;
}

// Each mass has its own ledge height and start. Noise moves the edge of a ledge,
// so it leaves the contour, and finer noise breaks the tread.
function ledge(outcrop: Outcrop, seed: number, x: number, z: number, height: number) {
  const { mass, relief } = outcrop;
  const { hash } = massAt(mass, seed, x, z);
  const least = Math.max(2, Math.ceil(relief / 2));
  const most = Math.max(least, Math.floor(1.4 * relief));
  const blocks = least + ((hash >>> 16) % (most - least + 1));
  const step = 2 * blocks,
    phase = 2 * ((hash >>> 24) % blocks);
  const edge = 0.3 * relief * noise(x, z, Math.max(3, mass / 3), seed ^ 0x8b5);
  const tread = phase + step * Math.round((height + edge - phase) / step);
  const rough = 2 * Math.round(0.15 * relief * noise(x, z, 3, seed ^ 0x1d3));
  return clamp(tread + rough, height - 2 * relief, height + 2 * relief);
}

/**
 * `ground` gives the original surface and `cut` the ledged height of an outcrop column. The slope is
 * measured on a world lattice as wide as half the span and blended between its points, so a tile
 * samples few columns beside its own. One instance serves one tile.
 */
export function outcropper(
  outcrop: Outcrop,
  seed: number,
  ground: (x: number, z: number) => number,
  work?: TerrainWork,
) {
  const { reach, slope, relief, forms } = outcrop;
  const lattice = <T>(sample: (i: number, j: number) => T) => {
    const cache = new Map<number, T>();
    return (i: number, j: number) => {
      const key = (j + 2 ** 20) * 2 ** 21 + i + 2 ** 20;
      let value = cache.get(key);
      if (value === undefined) cache.set(key, (value = sample(i, j)));
      return value;
    };
  };
  const read = lattice((i, j) => {
    work?.charge(1);
    return ground(i * reach, j * reach);
  });
  // Rise over run, in blocks per block, between lattice points a span apart.
  const rise = lattice(
    (i, j) =>
      Math.hypot(read(i + 1, j) - read(i - 1, j), read(i, j + 1) - read(i, j - 1)) / (4 * reach),
  );
  // The declared forms over one lattice cell.
  const over = lattice((i, j) => {
    work?.charge(forms.length);
    return forms.filter(
      ({ low, high }) =>
        low[0] < (i + 1) * reach &&
        high[0] > i * reach &&
        low[2] < (j + 1) * reach &&
        high[2] > j * reach,
    );
  });
  // Whether the greatest displacement, in ticks, could touch one of them over this column.
  const held = (x: number, z: number, height: number) => {
    const near = over(Math.floor(x / reach), Math.floor(z / reach));
    work?.charge(near.length);
    return near.some(
      ({ low, high }) =>
        low[0] <= x &&
        x < high[0] &&
        low[2] <= z &&
        z < high[2] &&
        low[1] <= height + 2 * relief &&
        high[1] >= height - 2 * relief,
    );
  };
  const cut = (x: number, z: number, height: number) => {
    const i = Math.floor(x / reach),
      j = Math.floor(z / reach);
    const u = x / reach - i,
      v = z / reach - j;
    const near = rise(i, j) * (1 - u) + rise(i + 1, j) * u;
    const far = rise(i, j + 1) * (1 - u) + rise(i + 1, j + 1) * u;
    const steep = near * (1 - v) + far * v;
    if (steep <= slope || held(x, z, height)) return;
    const t = clamp01(steep / slope - 1);
    const weight = t * t * (3 - 2 * t);
    return Math.round(height + weight * (ledge(outcrop, seed, x, z, height) - height));
  };
  return { cut };
}
