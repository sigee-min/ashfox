import { editOverlaps } from './coords';
import { dryAt } from './fields';
import type { NormalizedTerrain, Ocean, RegionEdit, TerrainWork } from './types';

export function oceanAt(ocean: Ocean, side: number, x: number, z: number) {
  const { width, depth, tiles } = ocean;
  if (!tiles.size || x < 0 || z < 0 || x >= width || z >= depth) return false;
  const tile = tiles.get(Math.floor(z / side) * (width / side) + Math.floor(x / side));
  if (typeof tile !== 'object') return !!tile;
  const i = (z % side) * side + (x % side);
  return !!(tile[i >>> 5]! & (1 << i));
}

function range(t: NormalizedTerrain, x: number, z: number, side: number) {
  const relief = Math.max(0, t.reliefTicks);
  let low = t.baseElevationTicks - relief,
    high = t.baseElevationTicks + relief;
  for (const form of t.landforms) {
    const r = form.radiusBlocks;
    if (form.x + r < x || form.z + r < z || form.x - r >= x + side || form.z - r >= z + side)
      continue;
    low += Math.min(0, form.deltaTicks);
    high += Math.max(0, form.deltaTicks);
  }
  return { low, high };
}

// Fades and priority blend within the contributors' extrema. A profiled
// or excluded patch, or any overlap with an edit, needs the exact field.
function uniform(t: NormalizedTerrain, edits: readonly RegionEdit[], x: number, z: number) {
  const side = t.tileBlocks;
  if (edits.some((e) => editOverlaps(e, x, z, x + side, z + side))) return;
  let { low, high } = range(t, x, z, side);
  for (const s of t.sources ?? []) {
    if (!s.weight || s.maxX <= x || s.maxZ <= z || s.minX >= x + side || s.minZ >= z + side)
      continue;
    if (s.dry) return;
    if (s.altitude || s.depth) continue;
    if (s.profile.axis.length || s.profile.erosion) return;
    const bounds = range(s.preset, x, z, side);
    low = Math.min(low, bounds.low - s.terrace);
    high = Math.max(high, bounds.high);
  }
  if (high < t.seaLevelTicks) return true;
  if (low >= t.seaLevelTicks) return false;
}

function walk(
  side: number,
  queue: Uint32Array,
  cross: (x: number, z: number) => void,
  submerged: (x: number, z: number) => boolean,
  left: number,
  top: number,
  start: number,
  mask: Uint32Array,
  visited: Uint32Array,
) {
  let tail = 0;
  const visit = (i: number) => {
    const word = i >>> 5,
      bit = 1 << i;
    if (visited[word]! & bit) return;
    visited[word]! |= bit;
    if (!submerged(left + (i % side), top + Math.floor(i / side))) return;
    mask[word]! |= bit;
    queue[tail++] = i;
  };
  visit(start);
  for (let head = 0; head < tail; head++) {
    const i = queue[head]!,
      u = i % side,
      v = Math.floor(i / side);
    if (u) visit(i - 1);
    else cross(left - 1, top + v);
    if (u + 1 < side) visit(i + 1);
    else cross(left + side, top + v);
    if (v) visit(i - side);
    else cross(left + u, top - 1);
    if (v + 1 < side) visit(i + side);
    else cross(left + u, top + side);
  }
  return tail;
}

// The only global frontier is a stack of tile entrances. A return across a
// different face can reach a second component, even after a long detour.
export function oceanOf(
  terrain: NormalizedTerrain,
  seed: number,
  edits: readonly RegionEdit[],
  belowSea: (x: number, z: number) => boolean,
  work?: TerrainWork,
): Ocean {
  const { minTx, minTz, maxTx, maxTz, tileBlocks: side, seaLevelTicks: level } = terrain;
  const width = (maxTx - minTx) * side,
    depth = (maxTz - minTz) * side;
  const cells = side * side;
  const tiles = new Map<number, Uint32Array | boolean>();
  const pending: number[] = [];
  work?.charge(0, 0, 0, cells * 4 + (width + depth) * 16);
  const queue = new Uint32Array(cells);
  const words = Math.ceil(cells / 32);
  const seen = new Map<number, Uint32Array>();
  const cross = (x: number, z: number) => {
    if (x >= 0 && x < width && z >= 0 && z < depth) pending.push(z * width + x);
  };
  const edges = (x: number, z: number, w: number, d: number, offset: number) => {
    for (let u = x; u < x + w; u++) {
      cross(u, z - offset);
      cross(u, z + d - 1 + offset);
    }
    for (let v = z; v < z + d; v++) {
      cross(x - offset, v);
      cross(x + w - 1 + offset, v);
    }
  };
  const submerged = (x: number, z: number) => {
    work?.charge(1);
    const wx = minTx * side + x,
      wz = minTz * side + z;
    return !dryAt(terrain, wx, wz, seed, work) && belowSea(wx, wz);
  };
  edges(0, 0, width, depth, 0);
  while (pending.length) {
    const entry = pending.pop()!;
    const x = entry % width,
      z = Math.floor(entry / width);
    const tx = Math.floor(x / side),
      tz = Math.floor(z / side);
    const key = tz * (maxTx - minTx) + tx;
    const left = tx * side,
      top = tz * side;
    let mask = tiles.get(key);
    if (mask === undefined) {
      work?.charge(
        4 * side + (terrain.sources?.length ?? 0),
        0,
        0,
        queue.byteLength + (pending.length + 4 * side) * 8,
      );
      const full = uniform(terrain, edits, minTx * side + left, minTz * side + top);
      if (full !== undefined) {
        tiles.set(key, full);
        if (full) edges(left, top, side, side, 1);
        continue;
      }
      work?.charge(0, 0, words * 8);
      mask = new Uint32Array(words);
      tiles.set(key, mask);
      seen.set(key, new Uint32Array(words));
    }
    if (typeof mask === 'boolean') continue;
    const start = (z % side) * side + (x % side);
    const visited = seen.get(key)!;
    if (visited[start >>> 5]! & (1 << start)) continue;
    if (walk(side, queue, cross, submerged, left, top, start, mask, visited) === cells)
      tiles.set(key, true);
  }
  return { width, depth, level, tiles };
}
