import assert from 'node:assert/strict';
import * as THREE from 'three';
import vectors from '../../../../packages/library/sdk/spec/ambience.vectors.json';
import {
  WORLD_AMBIENCE_TUNING,
  outdoorBedOcclusion,
  ambienceVoicePriority,
  type WorldAmbienceWire,
  type AmbienceVec3,
} from '../../../../packages/library/sdk/spec/ambience';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import {
  ambiencePosition,
  createAmbienceMixer,
} from '../../../../packages/library/sdk/three/core/worldAmbienceMix';
import { createWorldAmbience } from '../../../../packages/library/sdk/three/core/worldAmbience';
import { createFakeAudio } from '../support/fakeaudio';
import {
  GAME_ASSETS_FORMAT,
  GAME_ASSETS_VERSION,
} from '../../../../packages/library/sdk/spec/gameManifest';
import {
  createSoundService,
  type AmbiencePool,
} from '../../../../packages/library/sdk/three/core/soundPool';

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
const weatherLayer = { ...layer, rainCoupling: 1, windCoupling: 0.5 };
const ordinary = createAmbienceMixer({
  ...wire,
  emitters: [],
  beds: [{ ...bed, preset: 'rain_bed' }],
  presets: { rain_bed: { layers: [weatherLayer] } },
});
const weather = createAmbienceMixer({
  ...wire,
  emitters: [],
  beds: [{ ...bed, region: 'weather:rain' }],
  presets: { river_flow: { layers: [weatherLayer] } },
});
for (const rain of [0, 0.5, 1]) {
  near(ordinary([-2, 0, 0], 'noon', rain, 0)[0].gain, 1 + rain);
  near(weather([-2, 0, 0], 'noon', rain, 0)[0]?.gain ?? 0, rain * (1 + rain));
}
assert.equal(weather([-2, 0, 0], 'noon', 0, 1).length, 0);
assert.equal(weather([-2, 0, 0], 'night', 1, 1).length, 0);
assert.ok(
  weather([-2, 0, 0], 'noon', 0.5, 1)[0].gain > weather([-2, 0, 0], 'noon', 0.5, 0)[0].gain,
);

async function preparedSound() {
  const fake = createFakeAudio();
  const { listener, fetchFn, decodeAudio } = fake;
  const variant = {
    id: 'a',
    file: 'test.wav',
    sampleRate: 48000,
    channels: 1,
    frames: 48000,
    durationSeconds: 1,
    stream: false,
    playback: { kind: 'loop', startFrame: 0, endFrame: 48000 },
  } as const;
  const service = createSoundService(
    {
      scene: new THREE.Scene(),
      audioListener: listener as unknown as THREE.AudioListener,
      decodeAudio: decodeAudio as () => Promise<AudioBuffer>,
    },
    async () => ({
      format: GAME_ASSETS_FORMAT,
      version: GAME_ASSETS_VERSION,
      assets: [{ id: 'test', kind: 'sound', files: [], variants: [variant] }],
    }),
    fetchFn as typeof fetch,
  );
  const pool = service.ambience!;
  const clips = await pool.prepare(new Set(['test']));
  return { service, pool, clip: clips.get('test')!, fake };
}

async function failedStart() {
  const { service, pool, clip, fake } = await preparedSound();
  const bus = pool.listener.getInput();
  const other = pool.start(clip, bus, true);
  const before = service.stats().active;
  const context = fake.listener.context;
  const createGain = context.createGain;
  context.createGain = () => {
    const gain = createGain();
    const connect = gain.connect;
    gain.connect = (target) => {
      if (target === bus) throw new Error('setup failed');
      return connect(target);
    };
    return gain;
  };
  assert.throws(() => pool.start(clip, bus, true), /setup failed/);
  assert.equal(service.stats().active, before);
  assert.equal(fake.gains.at(-1)!.links.size, 0);
  context.createGain = createGain;

  const createSource = context.createBufferSource;
  context.createBufferSource = () => {
    const source = createSource();
    source.connect = (target) => {
      source.links.add(target);
      throw new Error('play failed');
    };
    return source;
  };
  assert.throws(() => pool.start(clip, bus, true), /play failed/);
  assert.equal(service.stats().active, before);
  const failed = fake.counters.sources.at(-1)!;
  assert.ok(failed.stopped);
  assert.equal(failed.onended, null);
  assert.equal(failed.links.size, 0);
  assert.equal(fake.gains.at(-1)!.links.size, 0);
  assert.ok(other.playing());
  service.dispose();
  assert.equal(service.stats().active, 0);
}

async function anchoredReuse() {
  const { service, pool, clip } = await preparedSound();
  const voice = pool.start(clip, pool.listener.getInput(), true);
  voice.audio.position.set(7, 2, -4);
  voice.release();
  const anchor = new THREE.Object3D();
  anchor.position.set(-4, 3, 10);
  await service.play('test', anchor);
  assert.equal(anchor.children[0], voice.audio);
  assert.deepEqual(voice.audio.getWorldPosition(new THREE.Vector3()), anchor.position);
  service.dispose();
}

function gainEnvelope(times: number[]) {
  let start = 0,
    end = 0,
    from = 0,
    to = 0;
  function at(t: number) {
    return t >= end ? to : from + (to - from) * ((t - start) / (end - start));
  }
  return {
    at,
    set value(value: number) {
      from = to = value;
    },
    cancelAndHoldAtTime(t: number) {
      from = to = at(t);
      start = end = t;
    },
    linearRampToValueAtTime(value: number, t: number) {
      times.push(t);
      end = t;
      to = value;
    },
    // An uncancelled ramp endpoint wins over an intermediate target.
    setTargetAtTime(value: number, t: number) {
      if (t >= end) to = value;
    },
  };
}

function fakePool() {
  let active = 0,
    filters = 0,
    reverbs = 0;
  const times: number[] = [];
  const gains: ReturnType<typeof gainEnvelope>[] = [];
  let peak = 0;
  const node = () => ({ connect() {}, disconnect() {} });
  const param = () => gainEnvelope(times);
  const busGains: typeof gains = [];
  const frequencies: typeof gains = [];
  const context = {
    currentTime: 0,
    createBiquadFilter() {
      filters++;
      const frequency = param();
      frequencies.push(frequency);
      return { ...node(), frequency, Q: {} };
    },
    createGain() {
      const gain = param();
      busGains.push(gain);
      return { ...node(), gain };
    },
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
      peak = Math.max(peak, ++active);
      const gain = param();
      gains.push(gain);
      const audio = {
        position: new THREE.Vector3(),
        gain: { gain },
        updateMatrixWorld() {},
      };
      return { audio, playing: () => true, release: () => active-- };
    },
  } as unknown as AmbiencePool;
  return {
    pool,
    context,
    times,
    gains,
    busGains,
    frequencies,
    peak: () => peak,
    stats: () => ({ active, filters, reverbs }),
  };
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
async function stageHandoff() {
  const { pool, context, gains, peak, stats } = fakePool();
  const limit = LOOK_QUALITY_TIERS.mobile.ambientVoicesMax;
  const emitters = Array.from({ length: limit }, (_, i) => ({ ...point, seed: String(i) }));
  const layers = [layer, { ...layer, stageMask: 1, gain: 0.5 }];
  const player = await createWorldAmbience(
    pool,
    { ...wire, emitters, presets: { river_flow: { layers } } },
    'mobile',
  );
  assert.ok(player);
  player.update(undefined, 'noon', 0, 0);
  assert.equal(stats().active, limit);
  const fade = WORLD_AMBIENCE_TUNING.crossfadeSeconds;
  for (let frame = 0; frame <= 30; frame++) {
    const now = (context.currentTime = 1 + (fade * frame) / 30);
    player.update(undefined, 'dawn', 0, 0);
    assert.ok(
      gains.some((gain) => gain.at(now) > 0),
      `silent frame ${frame}`,
    );
    if (frame === 15) {
      assert.ok(gains.slice(limit).some((g) => g.at(now) > 0 && g.at(now) < 0.5));
    }
  }
  assert.equal(peak(), limit);
  assert.equal(stats().active, limit);
  assert.equal(gains.length, 2 * limit);
  for (const gain of gains.slice(0, limit)) near(gain.at(1 + fade), 0);
  for (const gain of gains.slice(limit)) near(gain.at(1 + fade), 0.5);
  player.dispose();
}

async function deferredBed() {
  const { pool, context, busGains, frequencies, stats } = fakePool();
  const camera = new THREE.PerspectiveCamera();
  const limit = LOOK_QUALITY_TIERS.mobile.ambientVoicesMax;
  const emitters = Array.from({ length: limit }, (_, i) => ({ ...point, seed: String(i) }));
  const beds = [
    { ...bed, max: room.max, region: 'weather:rain', preset: 'rain_bed' as const, stageMask: 1 },
  ];
  const presets = { ...wire.presets, rain_bed: { layers: [{ ...layer, stageMask: 1 }] } };
  const player = await createWorldAmbience(
    pool,
    { ...wire, emitters, beds, presets, enclosures: [room] },
    'mobile',
  );
  assert.ok(player);
  camera.position.x = -2;
  player.update(camera, 'noon', 0, 0);
  assert.equal(stats().active, limit);
  context.currentTime = 1;
  player.update(camera, 'dawn', 1, 0);
  camera.position.x = 0;
  context.currentTime = 1.1;
  player.update(camera, 'dawn', 1, 0);
  assert.equal(stats().filters, 1);
  context.currentTime = 1 + WORLD_AMBIENCE_TUNING.crossfadeSeconds / 2;
  player.update(camera, 'dawn', 1, 0);
  assert.equal(stats().filters, 2);
  context.currentTime = 1.25;
  player.update(camera, 'dawn', 1, 0);
  const expected = outdoorBedOcclusion(room.openness);
  near(busGains[1].at(context.currentTime), expected.gain);
  near(frequencies[1].at(context.currentTime), expected.lowPassHz);
  player.dispose();
}

async function retargetGain() {
  const { pool, context, gains } = fakePool();
  const camera = new THREE.PerspectiveCamera();
  const player = await createWorldAmbience(pool, wire, 'mobile');
  assert.ok(player);
  player.update(camera, 'noon', 0, 0);
  context.currentTime = 0.25;
  camera.position.x = 12;
  const held = gains[0].at(context.currentTime);
  player.update(camera, 'noon', 0, 0);
  near(gains[0].at(context.currentTime), held);
  context.currentTime = 1;
  player.update(camera, 'noon', 0, 0);
  const [choice] = createAmbienceMixer(wire)([12, 0, 0], 'noon', 0, 0);
  near(gains[0].at(context.currentTime), choice.gain);
  player.dispose();
}

globalThis.__ashfoxEngineTestPromises?.push(
  lifecycle(),
  anchoredReuse(),
  failedStart(),
  stageHandoff(),
  deferredBed(),
  retargetGain(),
);

// Set ASHFOX_AMBIENCE_PAGE=/tmp/path.html and open the resulting file in Chrome.
if (process.env.ASHFOX_AMBIENCE_PAGE) {
  require('../support/ambpage').writeAmbiencePage(process.env.ASHFOX_AMBIENCE_PAGE);
}
