/**
 * Ownership: rock ledges on steep dry ground, cut from the blended surface (#5222).
 * Guarantees: a function of world column, seed and original surface alone; nothing changes at or
 * below the slope threshold unless a ledge beside it leaves it narrower than three columns, and
 * no column moves further than the declared relief. The pass adds no height narrower than three
 * columns that the ground did not have. Ground within the relief of a declared fill or cut is
 * left alone.
 */
import { clamp, clamp01 } from '@ashfox/internal-contracts';
import { valueNoise2d } from '../../../math/noise';
import { hashCoords } from './coords';
import type { FormBox, Outcrop, TerrainWork } from './types';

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

type Columns = (x: number, z: number) => number;

// The three places of a window along one axis, the one that reaches uphill first.
const toward = (rise: number) => (rise > 0 ? [0, -1, -2] : [-2, -1, 0]);

// Whether a 3x3 window holds nothing below `top`; the read stops at the first lower column.
function level(height: Columns, left: number, back: number, top: number) {
  for (let k = 0; k < 9; k++)
    if (height(left + (k % 3), back + Math.floor(k / 3)) < top) return false;
  return true;
}

// The opening at one column: the highest minimum of the 3x3 windows that hold it. On a slope an
// uphill window already holds nothing lower, so only a narrow column reads all of them.
function open(height: Columns, x: number, z: number, uphill: readonly [number, number]) {
  const top = height(x, z);
  const [across, along] = [toward(uphill[0]), toward(uphill[1])];
  for (const dz of along)
    for (const dx of across) if (level(height, x + dx, z + dz, top)) return top;
  let best = -Infinity;
  for (const dz of along)
    for (const dx of across) {
      let low = top;
      for (let k = 0; k < 9 && low > best; k++)
        low = Math.min(low, height(x + dx + (k % 3), z + dz + Math.floor(k / 3)));
      best = Math.max(best, low);
    }
  return best;
}

/** Square chunks of column heights that one store holds before the oldest leaves it. */
export const STORED_CHUNKS = 1024;
const NONE = -32768;

// Ticks by world column. Tiles of one plan share them; a column that left is read again.
function columns(sample: Columns) {
  const chunks = new Map<number, Int16Array>();
  const read = (x: number, z: number, known?: () => number) => {
    const key = (z >> 6) * 2 ** 20 + (x >> 6);
    let chunk = chunks.get(key);
    if (!chunk) {
      if (chunks.size >= STORED_CHUNKS) chunks.delete(chunks.keys().next().value!);
      chunks.set(key, (chunk = new Int16Array(4096).fill(NONE)));
    }
    const at = (z & 63) * 64 + (x & 63);
    if (chunk[at] === NONE) chunk[at] = known ? known() : sample(x, z);
    return chunk[at]!;
  };
  return read;
}

// One value per point of the slope lattice.
function lattice(sample: Columns) {
  const cache = new Map<number, number>();
  return (i: number, j: number) => {
    const key = (j + 2 ** 20) * 2 ** 21 + i + 2 ** 20;
    let value = cache.get(key);
    if (value === undefined) cache.set(key, (value = sample(i, j)));
    return value;
  };
}

// Whether the greatest displacement, in ticks, could touch a declared form over a column. The
// forms are filed once by the squares of columns that they cover.
function spared({ relief, forms }: Outcrop, work?: TerrainWork) {
  const filed = new Map<number, FormBox[]>();
  const square = (x: number, z: number) => (z >> 4) * 2 ** 20 + (x >> 4);
  for (const form of forms) {
    const { low, high } = form;
    for (let z = low[2] >> 4; z <= (high[2] - 1) >> 4; z++)
      for (let x = low[0] >> 4; x <= (high[0] - 1) >> 4; x++) {
        work?.charge(1);
        const key = square(x * 16, z * 16);
        const held = filed.get(key);
        if (held) held.push(form);
        else filed.set(key, [form]);
      }
  }
  return (x: number, z: number, height: number) => {
    const near = filed.get(square(x, z));
    if (!near) return false;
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
}

/**
 * `ground` gives the original surface and `cut` the final height of a column that the pass marks or
 * moves. The slope is measured on a world lattice as wide as half the span and blended between its
 * points. Heights are kept by column, so one instance serves all tiles of a field and reads each
 * column once.
 */
export function outcropper(
  outcrop: Outcrop,
  seed: number,
  sea: number,
  sample: Columns,
  work?: TerrainWork,
) {
  const { reach, slope } = outcrop;
  // The original surface; a caller that samples a column itself hands its way in.
  const ground = columns((x, z) => {
    work?.charge(1);
    return sample(x, z);
  });
  const read = (i: number, j: number) => ground(i * reach, j * reach);
  // Rise over run, in blocks per block, between lattice points a span apart.
  const rise = lattice(
    (i, j) =>
      Math.hypot(read(i + 1, j) - read(i - 1, j), read(i, j + 1) - read(i, j - 1)) / (4 * reach),
  );
  const held = spared(outcrop, work);
  const steepness = (x: number, z: number) => {
    const i = Math.floor(x / reach),
      j = Math.floor(z / reach);
    const u = x / reach - i,
      v = z / reach - j;
    const near = rise(i, j) * (1 - u) + rise(i + 1, j) * u;
    const far = rise(i, j + 1) * (1 - u) + rise(i + 1, j + 1) * u;
    return near * (1 - v) + far * v;
  };
  // A column can change only if it or one of those that its opening reads may move: a steep one
  // within two columns. The column itself is asked first.
  const stirred = (x: number, z: number) => {
    if (steepness(x, z) > slope) return true;
    for (let dz = -2; dz <= 2; dz++)
      for (let dx = -2; dx <= 2; dx++) if (steepness(x + dx, z + dz) > slope) return true;
    return false;
  };
  const ledged = columns((x, z) => {
    const height = ground(x, z);
    const steep = steepness(x, z);
    if (steep <= slope || held(x, z, height)) return height;
    const t = clamp01(steep / slope - 1);
    const weight = t * t * (3 - 2 * t);
    const moved = height + weight * (ledge(outcrop, seed, x, z, height) - height);
    // A dry column does not sink under the sea.
    return Math.max(Math.round(moved), Math.min(height, sea));
  });
  const cut = (x: number, z: number, height: number) => {
    ground(x, z, () => height);
    // Spared ground is settled before any slope or neighbour is read.
    if (held(x, z, height) || !stirred(x, z)) return;
    const raised = ledged(x, z);
    // Which way the ground rises, from lattice heights that the slope already holds.
    const i = Math.floor(x / reach),
      j = Math.floor(z / reach);
    const uphill = [read(i + 1, j) - read(i, j), read(i, j + 1) - read(i, j)] as const;
    const wide = open(ledged, x, z, uphill);
    // What was narrow before the pass stays; what the pass left or made narrow goes.
    const kept =
      wide === raised
        ? raised
        : Math.min(raised, wide + Math.max(0, height - open(ground, x, z, uphill)));
    const final = Math.max(kept, Math.min(height, sea));
    if (final !== height || steepness(x, z) > slope) return final;
  };
  return { ground, cut };
}
