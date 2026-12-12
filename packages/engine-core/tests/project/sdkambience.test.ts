import assert from 'node:assert/strict';
import * as THREE from 'three';
import vectors from '../../../../library/sdk/spec/ambience.vectors.json';
import {
  WORLD_AMBIENCE_TUNING,
  ambienceVoicePriority,
  type WorldAmbienceWire,
  type AmbienceVec3,
} from '../../../../library/sdk/spec/ambience';
import { LOOK_QUALITY_TIERS } from '../../../../library/sdk/spec/look';
import {
  ambiencePosition,
  createAmbienceMixer,
} from '../../../../library/sdk/three/core/worldAmbienceMix';
import { createWorldAmbience } from '../../../../library/sdk/three/core/worldAmbience';
import type { AmbiencePool } from '../../../../library/sdk/three/core/soundPool';

const near = (a: number, b: number) =>
  assert.ok(Math.abs(a - b) <= vectors.tolerance, `${a} != ${b}`);
const layer = {
  sound: 'test',
  gain: 1,
  stageMask: 2,
  innerRadius: 4,
  outerRadius: 20,
  rainCoupling: 0,
  windCoupling: 0,
};
const base = {
  preset: 'river_flow',
  stageMask: 3,
  gainScale: 1,
  seed: 'a',
  enclosure: -1,
} as const;
const point = { ...base, shape: 'point', position: [0, 0, 0] } as const;
const room = {
  id: 'r',
  min: [-1, -1, -1],
  max: [1, 1, 1],
  space: 'timber_room',
  openness: 0,
  adjacent: [],
} as const;
const bed = { ...base, region: 'r', min: [-40, -2, -5], max: [-1, 2, 5], clipPlanes: [] } as const;
const wire: WorldAmbienceWire = {
  emitters: [point],
  beds: [],
  enclosures: [],
  presets: { river_flow: { layers: [layer] } },
};

for (const v of vectors.distanceGain) {
  const rank = createAmbienceMixer({
    ...wire,
    presets: {
      river_flow: {
        layers: [{ ...layer, innerRadius: v.innerRadiusM, outerRadius: v.outerRadiusM }],
      },
    },
  });
  near(rank([v.distanceM, 0, 0], 'noon', 0, 0)[0]?.gain ?? 0, v.expected);
}
for (const v of vectors.polylineProjection) {
  const source = {
    ...base,
    shape: 'polyline',
    points: v.points as unknown as AmbienceVec3[],
  } as const;
  assert.deepEqual(
    ambiencePosition(source, v.point as unknown as AmbienceVec3),
    v.expected.closest,
  );
}
assert.deepEqual(
  ambiencePosition({ ...base, shape: 'box', min: room.min, max: room.max }, [4, 0, -2]),
  [1, 0, -1],
);
for (const v of vectors.voicePriority) near(ambienceVoicePriority(v.input), v.expected);
for (const v of vectors.outdoorBedOcclusion) {
  const enclosures = v.openness === null ? [] : [{ ...room, openness: v.openness }];
  const rank = createAmbienceMixer({ ...wire, emitters: [], beds: [bed, bed], enclosures });
  const hits = rank([v.openness === null ? -3 : 0, 0, 0], 'noon', 0, 0);
  assert.equal(hits.length, 1);
  near(hits[0].occlusion.gain, v.expected.gain);
  near(hits[0].occlusion.lowPassHz, v.expected.lowPassHz);
}
for (const v of vectors.crossEnclosureOcclusion) {
  const enclosures = v.enclosures.map(
    (e, i) => ({ ...room, ...e, min: [i * 3, -1, -1], max: [i * 3 + 1, 1, 1] }) as const,
  );
  const rank = createAmbienceMixer({
    ...wire,
    enclosures,
    emitters: [{ ...point, enclosure: v.emitterEnclosure }],
  });
  const [hit] = rank([v.listenerEnclosure * 3, 0, 0], 'noon', 0, 0);
  near(hit.occlusion.gain, v.expected.gain);
  near(hit.occlusion.lowPassHz, v.expected.lowPassHz);
}
const weather = createAmbienceMixer({
  ...wire,
  emitters: [],
  beds: [{ ...bed, preset: 'rain_bed' }],
  presets: { rain_bed: { layers: [{ ...layer, rainCoupling: 1, windCoupling: 0.5 }] } },
});
assert.equal(weather([-2, 0, 0], 'noon', 0, 1).length, 0);
assert.equal(weather([-2, 0, 0], 'night', 1, 1).length, 0);
assert.ok(
  weather([-2, 0, 0], 'noon', 0.5, 1)[0].gain > weather([-2, 0, 0], 'noon', 0.5, 0)[0].gain,
);

function fakePool() {
  let active = 0,
    filters = 0,
    reverbs = 0;
  const times: number[] = [];
  const node = () => ({ connect() {}, disconnect() {} });
  const param = () => ({
    cancelAndHoldAtTime() {},
    linearRampToValueAtTime(_: number, t: number) {
      times.push(t);
    },
  });
  const context = {
    currentTime: 0,
    createBiquadFilter() {
      filters++;
      return { ...node(), frequency: param(), Q: {} };
    },
    createGain: () => ({ ...node(), gain: param() }),
    createConvolver() {
      reverbs++;
      return node();
    },
  };
  const listener = Object.assign(new THREE.Object3D(), { context, getInput: node });
  const pool = {
    listener,
    prepare: async () => new Map([['test', { buffer: {} }]]),
    start() {
      active++;
      const audio = {
        position: new THREE.Vector3(),
        gain: { gain: param() },
        updateMatrixWorld() {},
      };
      return { audio, playing: () => true, release: () => active-- };
    },
  } as unknown as AmbiencePool;
  return { pool, context, times, stats: () => ({ active, filters, reverbs }) };
}

async function lifecycle() {
  const { pool, context, times, stats } = fakePool();
  const camera = new THREE.PerspectiveCamera();
  const limit = LOOK_QUALITY_TIERS.mobile.ambientVoicesMax;
  const emitters = Array.from({ length: limit * 3 }, (_, i) => ({
    ...point,
    enclosure: i < limit / 2 ? 0 : 1,
    seed: String(i),
  }));
  const enclosures = [room, { ...room, id: 'b', min: [2, -1, -1], max: [4, 1, 1] } as const];
  const player = await createWorldAmbience(
    pool,
    { ...wire, emitters, enclosures, reverb: { timber_room: 'test' } },
    'mobile',
  );
  assert.ok(player);
  player.update(camera, 'noon', 0, 0);
  assert.deepEqual(stats(), { active: limit, filters: 2, reverbs: 1 });
  assert.equal(times[0], WORLD_AMBIENCE_TUNING.crossfadeSeconds);
  context.currentTime = 0.24;
  player.update(camera, 'night', 0, 0);
  assert.equal(times.length, limit);
  context.currentTime = 0.25;
  player.update(camera, 'night', 0, 0);
  assert.equal(times.length, 2 * limit);
  assert.equal(stats().active, limit);
  context.currentTime = 0.25 + WORLD_AMBIENCE_TUNING.crossfadeSeconds;
  player.update(camera, 'night', 0, 0);
  assert.equal(stats().active, 0);
  context.currentTime = 1;
  player.update(camera, 'noon', 0, 0);
  assert.equal(stats().active, limit);
  player.dispose();
  assert.equal(stats().active, 0);
  assert.equal(camera.children.length, 0);
}
globalThis.__ashfoxEngineTestPromises?.push(lifecycle());

// Set ASHFOX_AMBIENCE_PAGE=/tmp/path.html and open the resulting file in Chrome.
if (process.env.ASHFOX_AMBIENCE_PAGE) {
  require('../support/ambiencePage').writeAmbiencePage(process.env.ASHFOX_AMBIENCE_PAGE);
}
