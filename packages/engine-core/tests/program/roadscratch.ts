import { testBridgeProfiles } from '../support/look';
type RoutedEntry = Parameters<typeof gradeSingleRoutedEntry>[1];
type RoadRouteOptions = Parameters<
  ReturnType<typeof import('../../src/compiler/world/astar').createRoadRouter>
>[0];
import {
  gradeSingleRoutedEntry,
  type RoadCompileCtx,
} from '../../src/compiler/world/roadGradePass';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRoadRepulsion } from '../../src/compiler/world/roadWaypoints';
import { createRoadRouter } from '../../src/compiler/world/astar';
import { compileRoadNetwork } from '../../src/compiler/world/layout';
import { parseWorldSource } from '../../src/project/world';

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

const countGrids = (count: number, run: () => void) => {
  let grids = 0;
  const track = <
    T extends
      | Float32ArrayConstructor
      | Int32ArrayConstructor
      | Float64ArrayConstructor
      | Uint8ArrayConstructor,
  >(
    native: T,
  ): T =>
    new Proxy(native, {
      construct(target, args) {
        const array = Reflect.construct(target, args) as ArrayLike<number>;
        if (array.length >= count) grids++;
        return array;
      },
    });
  const originals = { Float32Array, Int32Array, Float64Array, Uint8Array };
  try {
    Object.assign(globalThis, {
      Float32Array: track(Float32Array),
      Int32Array: track(Int32Array),
      Float64Array: track(Float64Array),
      Uint8Array: track(Uint8Array),
    });
    run();
  } finally {
    Object.assign(globalThis, originals);
  }
  return grids;
};

const tunnel = {
  name: 'pass',
  p0: [-8, 0],
  p1: [8, 0],
  spine2d: [
    [-8, 0],
    [0, 1],
    [8, 0],
  ],
  spine3d: [
    [-8, 0, 0],
    [0, 0, 1],
    [8, 0, 0],
  ],
  portalRadius: 2,
  lengthM: 17,
} as const;

const verifyLegs = (opts: RoadRouteOptions) => {
  const count = opts.gridSize ** 2;
  const buildings = new Uint8Array(count);
  const allocations = countGrids(count, () => {
    const routePath2d = createRoadRouter(opts.gridSize);
    const route = () => routePath2d({ ...opts, blocked: (index) => Boolean(buildings[index]) });
    const first = route();
    buildings.fill(1);
    const failed = route();
    assert.equal(failed, null);
    buildings.fill(0);
    assert.deepEqual(route(), first);
    const shortcut = routePath2d({ ...opts, caveTunnels: [tunnel] });
    const reverse = routePath2d({
      ...opts,
      caveTunnels: [tunnel],
      waypoints: [...opts.waypoints].reverse(),
    });
    const multi = routePath2d({
      ...opts,
      waypoints: [
        [-12, 0],
        [0, 12],
        [12, 0],
      ],
    });
    assert.deepEqual(route(), first);
    assert.equal(
      digest([first, failed, shortcut, reverse, multi].map((path) => path?.pts2d ?? null)),
      'c5b48d82a192714048f501a6fb3e0e1a055c796c446f843b0eb6edd4f0fcec3e',
      'lake, explicit no-path and tunnel trials',
    );
    for (let i = 0; i < 100; i++)
      routePath2d({
        ...opts,
        waypoints: [
          [-12, 0],
          [-11, 0],
        ],
      });
  });
  assert.equal(allocations, 3, 'one score, parent and tag grid across all searches');
};

const verifyJunction = () => {
  const source = parseWorldSource(
    `ashfox 1
world junction {
 terrain { size = 64u; chunk_size = 32u; sea_level = 0; seed = 3; }
 region land { landform = continent; at = (0, 0); radius = 30; elevation = 10; climate = temperate; blend = 4; }
 road east { from = (-24, 0); to = (24, 0); width = 3; max_slope = 0.5; surface = stone; }
 road north { from = (0, -24); to = (0, 24); width = 3; max_slope = 0.5; surface = stone; }
 landmark cairn { kind = monolith; at = (0, 0); elevation = 4; }
}`,
    'junction.ashfox',
  );
  const count = 65 ** 2;
  const heights = new Float32Array(count).fill(10);
  const locked = new Uint8Array(count);
  const result = compileRoadNetwork(
    source,
    [],
    locked,
    heights,
    new Float32Array(count),
    new Uint8Array(count),
    { riverMask: new Float32Array(count), waterLevel: new Float32Array(count).fill(-1e6) },
    65,
    1,
    'junction.ashfox',
    testBridgeProfiles,
  );
  assert.equal(
    digest([{ roads: result.roads, bridgePlans: result.bridgePlans }, locked, heights]),
    '9ba45f87ba0c10a7ad1c8c1e180c2263e3e21899fc40bdd57bce715a8d5aa340',
    'pre-change junction, locks and graded terrain',
  );
  for (const landmarks of [source.landmarks, []]) {
    const allocations = countGrids(count, () => {
      const forRoute = createRoadRepulsion({ ...source, landmarks }, 65);
      const masks = Array.from({ length: 512 }, (_, i) => forRoute([[i % 2 ? 3 : 0, 0]]));
      for (const [i, mask] of masks.entries())
        assert.equal(mask(32 * 65 + 32), Boolean(landmarks.length && i % 2));
    });
    assert.equal(allocations, landmarks.length);
  }
};
export const verifyRoadScratch = (opts: RoadRouteOptions) => {
  verifyLegs(opts);
  verifyJunction();
};

export const measureGrading = (ctx: RoadCompileCtx, entries: readonly RoutedEntry[]) => {
  let allocations = 0;
  let initialized = 0;
  const trackGridAllocations = <
    T extends Float32ArrayConstructor | Int32ArrayConstructor | Uint32ArrayConstructor,
  >(
    native: T,
  ): T =>
    new Proxy(native, {
      construct(target, args) {
        const buffer = Reflect.construct(target, args) as Float32Array | Int32Array | Uint32Array;
        if (buffer.length !== ctx.heights.length) return buffer;
        allocations++;
        if (target === nativeTags) {
          return new Proxy(buffer, {
            set(target, key, value) {
              initialized++;
              return Reflect.set(target, key, value);
            },
            get(target, key) {
              const value = Reflect.get(target, key);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
        return buffer;
      },
    });
  const { Float32Array: nativeFloat, Int32Array: nativeInt, Uint32Array: nativeTags } = globalThis;
  globalThis.Uint32Array = trackGridAllocations(nativeTags);
  globalThis.Float32Array = trackGridAllocations(nativeFloat);
  globalThis.Int32Array = trackGridAllocations(nativeInt);
  try {
    const bridges: Parameters<typeof gradeSingleRoutedEntry>[2] = [];
    const roads = entries.map((entry) => gradeSingleRoutedEntry(ctx, entry, bridges, new Map()));
    if (allocations)
      assert.ok(
        initialized > 0 && initialized < entries.length * 1000,
        `initialized ${initialized} cells`,
      );
    return { allocations, roads };
  } finally {
    globalThis.Float32Array = nativeFloat;
    globalThis.Int32Array = nativeInt;
    globalThis.Uint32Array = nativeTags;
  }
};
