import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk, worldLightFixtures } from '../../src';
import { godotPointPool } from '../support/nativewire/godotpoints';
import { WORLD_POINT_LIGHT } from '../../../library/sdk/spec/lightFixtures';
import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import {
  POINT_SHADOW_NEAR_M,
  POINT_SHADOW_FADE_FRAMES,
} from '../../../library/sdk/spec/pointShadows';
import { godotSchedule } from '../support/nativewire/godot';
import {
  binWorldLights,
  selectNearbyLights,
  createWorldLighting,
  type AshfoxWorldNightLight,
} from '../../../library/sdk/three/adapters/v185';

const heavy = 'custom_luminaire';
const normal = 'custom_ambient';
worldLightFixtures.register(heavy, 8);
worldLightFixtures.register(normal, 1);
const runtime = generateRuntimeSdk('godot')[0]!.content;
const unity = generateRuntimeSdk('unity').find(
  (file) => file.fileName === 'AshfoxRuntime.cs',
)!.content;
assert.match(unity, /bool shadow = false;/);
assert.ok(unity.includes(`{ "${heavy}", 8d }`));
assert.match(unity, /Weight => FixtureWeights\[fixture\]/);

const light = (id: string, x: number, fixture = normal): AshfoxWorldNightLight => ({
  id,
  fixture,
  position: [x, 0, 0],
  radius: fixture === heavy ? 4 : 5,
  intensity: 20,
  color: '#ffffff',
  sourceKind: 'poi',
});
const room = {
  ...light('hall/a', 5),
  sourceKind: 'building',
  enclosure: { min: [-1, -1, -1], max: [5, 1, 1] },
} as const;
const state = {
  defaultStage: 'night',
  timeStages: [],
  weatherPresets: [],
  nightLights: [
    light('right', 8, heavy),
    light('left', -8, heavy),
    light('same', 8, heavy),
    ...Array.from({ length: 12 }, (_, i) => light('street' + i, i + 2)),
  ],
  interiorLights: [
    room,
    { ...room, id: 'hall/b', position: [5.0001, 0, 0] as const },
    { ...room, id: 'shop/a' },
  ],
  subterraneanLights: [{ ...room, id: 'cave/a', position: [6, 0, 0] as const }],
};
const pool = godotPointPool(runtime);
assert.equal(pool.index(state), '');
const index = binWorldLights(state);
const vector = (x: number) => Object.assign([x, 0, 0], { x, y: 0, z: 0, is_finite: () => true });
function compare(x: number, direction: number, level: number, count: number, ids: string[]) {
  const picks = selectNearbyLights(
    index,
    new THREE.Vector3(x, 0, 0),
    new THREE.Vector3(direction, 0, 0),
    count,
    level,
  );
  assert.deepEqual(
    picks.map((p) => p.source.data.id),
    ids,
  );
  assert.deepEqual(pool.select(vector(x), vector(direction), level, count, 1).ids, ids);
}
compare(0, 1, 1, 1, ['hall/a']);
compare(-2, 1, 1, 1, ['left']);
compare(0, 0, 1, 4, ['left', 'right', 'same', 'hall/a']);
compare(0, 1, 0, 8, ['hall/a', 'shop/a', 'cave/a']);
compare(0, 1, 1, 2, ['right', 'hall/a']);
compare(0, -1, 1, 2, ['left', 'hall/a']);
compare(92, 1, 1, 1, ['street11']);
assert.match(
  godotPointPool(runtime).index({ ...state, nightLights: [light('unknown', 1, 'missing')] }),
  /Unknown fixture/,
);

// One bin, equal weights and no view bias make stable distance order exhaustive.
function denseSelection(n: number, count: number) {
  const nightLights = Array.from({ length: n }, (_, i) =>
    light('street/' + i, 1 + Math.floor((n - 1 - i) / 2) / n),
  );
  const interiorLights = Array.from({ length: n }, (_, i) => ({
    ...room,
    id: 'room' + i + '/a',
  }));
  const dense = godotPointPool(runtime);
  assert.equal(dense.index({ nightLights, interiorLights }), '');
  const reserve = Math.max(1, Math.floor(count / WORLD_POINT_LIGHT.reserveShare));
  const byDistance = (a: AshfoxWorldNightLight, b: AshfoxWorldNightLight) =>
    a.position[0] - b.position[0];
  const expected = [
    ...nightLights.sort(byDistance).slice(0, count - reserve),
    ...interiorLights.sort(byDistance).slice(0, reserve),
  ].map((v) => v.id);
  assert.deepEqual(dense.select(vector(0), vector(0), 1, count, 0).ids, expected);
  const work = dense.work();
  assert.ok(work.peak >= count && work.peak <= count * 2 + reserve);
  assert.ok(work.comparisons >= n);
  return work.comparisons;
}
for (const count of [4, 16]) {
  const small = denseSelection(512, count);
  const large = denseSelection(1024, count);
  assert.ok(large <= 2.1 * small, JSON.stringify({ small, large }));
}

const malformed = godotPointPool(runtime);
assert.equal(
  malformed.index({
    nightLights: [
      { ...light('string', 1), shadow: 'false' },
      { ...light('enabled', 2), shadow: true },
    ],
  }),
  '',
);
assert.deepEqual(malformed.select(vector(0), vector(0), 1, 2, 1), {
  ids: ['string', 'enabled'],
  shadows: ['enabled'],
});

// JS always divides as floats. Integer dictionary coordinates need a float divisor in Godot.
assert.ok(runtime.includes('var bin_metres: float = float(WORLD_POINT_LIGHT.binMetres)'));
for (const axis of [0, 2]) {
  assert.ok(runtime.includes(`floori(p[${axis}] / bin_metres)`));
}

const competition = {
  ...state,
  interiorLights: [],
  subterraneanLights: [],
  nightLights: [
    light('omitted', 1),
    { ...light('off', 2), shadow: false },
    { ...light('on', 3), shadow: true },
    { ...light('next', 4), shadow: true },
  ],
};
const native = godotPointPool(runtime);
assert.equal(native.index(competition), '');
assert.deepEqual(native.select(vector(0), vector(1), 1, 4, 1), {
  ids: ['omitted', 'off', 'on', 'next'],
  shadows: ['on'],
});
const root = new THREE.Group();
const lighting = createWorldLighting(root, competition, { maxLights: 4, shadowLights: 1 });
lighting.update(new THREE.PerspectiveCamera(), 0.1);
const casters: number[] = [];
root.traverse((node) => {
  if (node instanceof THREE.PointLight && node.castShadow) casters.push(node.position.x);
});
assert.deepEqual(casters, [3]);
lighting.dispose();
assert.equal(root.children.length, 0);

const load = runtime.slice(runtime.indexOf('func load_world_from_dict'));
assert.match(
  load,
  /AshfoxWorldWire\.lights_error[\s\S]*?return null[\s\S]*?_index_point_sources[\s\S]*?AshfoxWorldHandle\.new[\s\S]*?_worlds\[handle\] = true/,
);
const prefix = Array.from({ length: 256 }, (_, i) => light(String(i), 1));
for (const field of ['nightLights', 'interiorLights', 'subterraneanLights']) {
  assert.match(godotPointPool(runtime).index({ [field]: {} }), /must be a list/);
  for (const bad of [
    null,
    { position: [0, 0] },
    { position: [1, NaN, 2] },
    { radius: Infinity },
    { intensity: -Infinity },
    { flicker: NaN },
    { color: 1 },
    { fixture: 'unknown' },
    { enclosure: { min: [0, 0], max: [1, 2, 3] } },
    { sourceKind: 'building', id: 42 },
  ]) {
    const candidate = godotPointPool(runtime);
    const last = bad === null ? null : { ...light('last', 1), ...bad };
    const message = candidate.index({ ...state, [field]: [...prefix, last] });
    assert.ok(message.includes('worldState.' + field + '[256]'), message);
    assert.deepEqual(candidate.select(vector(0), vector(1), 1, 4, 1).ids, []);
  }
}

// A short-range lower ID must keep its light but yield its cube, even mid-refresh.
const high = LOOK_QUALITY_TIERS.high;
const changing = { ...light('changing', 1), shadow: true };
const neighbor = { ...light('neighbor', 2), shadow: true };
const pair = godotPointPool(runtime);
assert.equal(pair.index({ nightLights: [changing, neighbor] }), '');
const selectPair = () => pair.select(vector(0), vector(1), 1, 2, 1);
for (const radius of [0.05, POINT_SHADOW_NEAR_M, POINT_SHADOW_NEAR_M + Number.EPSILON]) {
  changing.radius = 1;
  assert.deepEqual(selectPair().shadows, ['changing']);
  const schedule = godotSchedule(runtime);
  const position = [1, 0, 0];
  schedule.activate(0, position, changing.radius, 0);
  for (const job of schedule.plan(0, high.pointShadowFacesPerFrame)) schedule.complete(job, 0);
  changing.radius = radius;
  assert.deepEqual(selectPair(), { ids: ['changing', 'neighbor'], shadows: ['neighbor'] });
  schedule.activate(0, position, radius, 1);
  schedule.activate(1, [2, 0, 0], neighbor.radius, 1);
  const faces = [];
  for (const frame of [1, 2]) {
    const jobs = schedule.plan(frame, high.pointShadowFacesPerFrame);
    assert.equal(jobs.length, 3);
    for (const job of jobs) {
      assert.equal(job.light, 1);
      faces.push(job.face);
      schedule.complete(job, frame);
    }
    assert.equal(schedule.fade(1, frame), (frame - 1) / POINT_SHADOW_FADE_FRAMES);
  }
  assert.deepEqual(faces, [0, 1, 2, 3, 4, 5]);
  assert.equal(schedule.fade(1, 1 + POINT_SHADOW_FADE_FRAMES), 1);
  assert.deepEqual(schedule.plan(3, high.pointShadowFacesPerFrame), []);
}
