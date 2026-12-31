import { createLazyValue } from '../../../lazy';
import type { GridState } from '../contract';
import { cacheBlockState } from './atlasTiles';
import { partitionBoxes, type LocalBoxSpec } from './shapes';
import { shapeBoxSpecs } from './subvoxel';

interface VoxelSky {
  memory: WebAssembly.Memory;
  reserve(bytes: number): number;
  diffuse(side: number, height: number): number;
  coverage(width: number, height: number, depth: number): number;
}

interface Cover {
  id: number;
  closed: number;
  halves: number;
  filled: number;
  cover: number;
  transmission: number;
}

function startSky() {
  try {
    const load = globalThis.ASHFOX_LOAD_VOXEL_MODULE;
    if (typeof load !== 'function') throw new Error('missing module loader');
    const module = new WebAssembly.Module(new Uint8Array(load()));
    const api = new WebAssembly.Instance(module).exports as WebAssembly.Exports & VoxelSky;
    if (
      !(api.memory instanceof WebAssembly.Memory) ||
      api.reserve?.length !== 1 ||
      api.diffuse?.length !== 2 ||
      api.coverage?.length !== 3
    )
      throw new Error('missing or incompatible coverage export');
    api.reserve(0);
    const reach = api.coverage(0, 0, 0);
    if (reach <= 0 || reach > 16) throw new Error('invalid coverage reach');
    function reserve(bytes: number) {
      const at = api.reserve(bytes);
      if (at < 0) throw new RangeError('Voxel coverage window exceeds module capacity');
      return at;
    }
    return { api, reach, reserve, cache: new Map<string, Cover>() };
  } catch (error) {
    throw new Error('Cannot load ashfox-voxel.wasm for structure lighting: ' + String(error));
  }
}

export const voxelSky = createLazyValue(startSky);

const air: Cover = { id: 0, closed: 0, halves: 0, filled: 0, cover: 0, transmission: 1 };
const full: LocalBoxSpec[] = [{ from: [0, 0, 0], to: [16, 16, 16] }];
const states = new WeakMap<GridState, Cover & { roof: boolean }>();

function measure(boxes: readonly LocalBoxSpec[]) {
  if (!boxes.length) return air;
  const { api, reserve, cache } = voxelSky();
  const bounds = Float32Array.from(
    boxes.flatMap((b) => [...b.from, ...b.to]),
    (n) => n / 16,
  );
  const key = bounds.join();
  const known = cache.get(key);
  if (known) return known;
  const at = reserve(bounds.byteLength);
  new Float32Array(api.memory.buffer, at, bounds.length).set(bounds);
  const id = api.coverage(0, 0, 0);
  if (id < 0) throw new RangeError('Invalid opaque voxel geometry (' + id + ')');
  const result = new DataView(api.memory.buffer, at, 8);
  const data = {
    id,
    closed: result.getUint8(0),
    halves: result.getUint8(1),
    filled: result.getUint8(2),
    cover: result.getUint8(3),
    transmission: result.getFloat32(4, true),
  };
  cache.set(key, data);
  return data;
}

export function lightCoverage(state: GridState) {
  const cached = states.get(state);
  if (cached) return cached;
  const { descriptor: desc } = state;
  if (desc.shape === 'air') return { ...air, roof: false };
  const { parsed, facing } = cacheBlockState(state);
  const boxes = desc.shape === 'full' ? full : shapeBoxSpecs(desc, parsed, facing);
  const solid = desc.foliage || desc.clinging ? [] : partitionBoxes(boxes);
  const opaque = solid.filter((b) => (b.layer ?? desc.layer) !== 'cutout');
  const geometry = measure(opaque);
  // Transparent material can close a column without blocking daylight.
  const roof = (opaque.length === solid.length ? geometry : measure(solid)).cover !== 0;
  const halves = boxes.reduce(
    (mask, box) => mask | Number(box.from[1] < 8) | (Number(box.to[1] > 8) << 1),
    0,
  );
  const coverage = { ...geometry, halves, roof };
  states.set(state, coverage);
  return coverage;
}
