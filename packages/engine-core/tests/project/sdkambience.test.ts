import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import vectors from '../../../../packages/library/sdk/spec/ambience.vectors.json';
import { environment } from '../../../library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WetnessController } from '../../../../packages/library/sdk/spec/wetness';
import { createWorldWeatherController } from '../../../../packages/library/sdk/three/adapters/v185';
import { generateRuntimeSdk } from '../../src';
import { projectSdkEnvironment } from '../../src/compiler/world/ambientDesign';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import {
  WORLD_AMBIENCE_TUNING,
  ambienceVoicePriority,
  type AmbienceVec3,
  type WorldAmbienceWire,
} from '../../../../packages/library/sdk/spec/ambience';
import {
  ambiencePosition,
  createAmbienceMixer,
} from '../../../../packages/library/sdk/three/core/worldAmbienceMix';
import { renderFixture } from '../support/ambpage';
import { probeSwitch, runBrowserModule, runWebgl2Probes } from '../support/chromeHarness';
import { compileWithStdLook, repoSource, testWorldAmbient } from '../support/look';
import { registerTest } from '../support/pending';
import { ALL_STD_PRESETS, STD_AMBIENT_PATH, STD_AMBIENT_SOURCE } from '../support/worldparticles';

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
const bed = {
  ...base,
  region: 'r',
  min: [-40, -2, -5],
  max: [-1, 2, 5],
  clipPlanes: [],
} as const;
const wire: WorldAmbienceWire = {
  emitters: [point],
  beds: [],
  enclosures: [],
  presets: { river_flow: { layers: [layer] } },
};

// 1. Pure data: mixer distance gain, geometry projection, voice priority, occlusion, weather coupling.
for (const v of vectors.distanceGain) {
  const rank = createAmbienceMixer({
    ...wire,
    presets: {
      river_flow: {
        layers: [
          {
            ...layer,
            innerRadius: v.innerRadiusM,
            outerRadius: v.outerRadiusM,
          },
        ],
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
  const rank = createAmbienceMixer({
    ...wire,
    emitters: [],
    beds: [bed, bed],
    enclosures,
  });
  const hits = rank([v.openness === null ? -3 : 0, 0, 0], 'noon', 0, 0);
  assert.equal(hits.length, 1);
  near(hits[0]!.occlusion.gain, v.expected.gain);
  near(hits[0]!.occlusion.lowPassHz, v.expected.lowPassHz);
}
for (const v of vectors.crossEnclosureOcclusion) {
  const enclosures = v.enclosures.map(
    (e, i) =>
      ({
        ...room,
        ...e,
        min: [i * 3, -1, -1],
        max: [i * 3 + 1, 1, 1],
      }) as const,
  );
  const rank = createAmbienceMixer({
    ...wire,
    enclosures,
    emitters: [{ ...point, enclosure: v.emitterEnclosure }],
  });
  const [hit] = rank([v.listenerEnclosure * 3, 0, 0], 'noon', 0, 0);
  near(hit!.occlusion.gain, v.expected.gain);
  near(hit!.occlusion.lowPassHz, v.expected.lowPassHz);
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
  near(ordinary([-2, 0, 0], 'noon', rain, 0)[0]!.gain, 1 + rain);
  near(weather([-2, 0, 0], 'noon', rain, 0)[0]?.gain ?? 0, rain * (1 + rain));
}
assert.equal(weather([-2, 0, 0], 'noon', 0, 1).length, 0);
assert.equal(weather([-2, 0, 0], 'night', 1, 1).length, 0);
assert.ok(
  weather([-2, 0, 0], 'noon', 0.5, 1)[0]!.gain > weather([-2, 0, 0], 'noon', 0.5, 0)[0]!.gain,
);

// 2. Real fixed-rate (48 kHz) OfflineAudioContext execution in headless Chrome.
interface AmbienceAudioReport {
  readonly mix: readonly (readonly [number, number])[];
  readonly river: readonly (readonly [number, number])[];
  readonly wind: readonly (readonly [number, number])[];
  readonly stressPeak: number;
  readonly stressLimit: number;
  readonly crossfadeMinRms: number;
  readonly crossfadeEndRms: number;
  readonly crossfadePeak: number;
  readonly anchorMatched: boolean;
  readonly failedStartPreserved: boolean;
}

const BROWSER_PROBE = `
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WORLD_AMBIENCE_TUNING } from '../../../../packages/library/sdk/spec/ambience';
import { GAME_ASSETS_FORMAT, GAME_ASSETS_VERSION } from '../../../../packages/library/sdk/spec/gameManifest';
import { createSoundService } from '../../../../packages/library/sdk/three/core/soundPool';
import { createWorldAmbience } from '../../../../packages/library/sdk/three/core/worldAmbience';
import { encodeWav } from '../../../audio-core/src/wav';

const RATE = 48000;
const STOPS = [-4, 4, 39, 54, 39];
const STOP_SEC = 1;

function rmsWindow(samples: Float32Array, start: number, end: number): number {
  let sum = 0;
  for (let i = start; i < end; i++) sum += samples[i]! * samples[i]!;
  return Math.sqrt(sum / Math.max(1, end - start));
}

function stopStereoRms(buffer: AudioBuffer): [number, number][] {
  return STOPS.map((_, i) => {
    const end = (i + 1) * STOP_SEC * RATE;
    const start = end - Math.floor(RATE * 0.4);
    return [
      rmsWindow(buffer.getChannelData(0), start, end),
      rmsWindow(buffer.getChannelData(1), start, end),
    ];
  });
}

async function renderTravel(data: { wire: any; assets: any }, preset?: string) {
  const ctx = new OfflineAudioContext(2, RATE * STOP_SEC * STOPS.length, RATE);
  THREE.AudioContext.setContext(ctx);
  const listener = new THREE.AudioListener();
  const camera = new THREE.PerspectiveCamera();
  listener.setMasterVolume(0.25);
  camera.add(listener);
  const service = createSoundService({ audioListener: listener }, async () => ({ assets: data.assets }), fetch);
  const presets = preset ? { [preset]: data.wire.presets[preset] } : data.wire.presets;
  const player = await createWorldAmbience(service.ambience!, { ...data.wire, presets }, 'balanced');
  if (!player) throw new Error('Expected ambience player');
  let peak = 0;
  const tick = (x: number) => {
    camera.position.x = x;
    camera.updateMatrixWorld();
    player.update(camera, 'noon', 0, 0.5);
    peak = Math.max(peak, service.stats().active);
  };
  tick(STOPS[0]!);
  const steps = STOPS.length * STOP_SEC * 20;
  const pauses = Array.from({ length: steps - 1 }, (_, i) => ctx.suspend((i + 1) / 20));
  const rendering = ctx.startRendering();
  for (let i = 0; i < pauses.length; i++) {
    await pauses[i];
    tick(STOPS[Math.floor((i + 1) / (STOP_SEC * 20))]!);
    await ctx.resume();
  }
  const buffer = await rendering;
  player.dispose();
  if (service.stats().active !== 0) throw new Error('Leaked audio voice after player dispose');
  service.dispose();
  return { buffer, peak };
}

function sineDataUrl(hz: number, seconds: number): string {
  const n = Math.floor(RATE * seconds);
  const pcm = new Float64Array(n);
  for (let i = 0; i < n; i++) pcm[i] = 0.5 * Math.sin((2 * Math.PI * hz * i) / RATE);
  const wav = encodeWav(pcm, RATE, 1);
  let bin = '';
  for (let i = 0; i < wav.length; i++) bin += String.fromCharCode(wav[i]!);
  return 'data:audio/wav;base64,' + btoa(bin);
}

async function runCrossfadeAndPool() {
  const toneUrl = sineDataUrl(440, 1);
  const manifest = {
    format: GAME_ASSETS_FORMAT,
    version: GAME_ASSETS_VERSION,
    assets: [{
      id: 'tone',
      kind: 'sound' as const,
      files: [],
      variants: [{
        id: 'a',
        file: toneUrl,
        sampleRate: RATE,
        channels: 1,
        frames: RATE,
        durationSeconds: 1,
        stream: false,
        playback: { kind: 'loop' as const, startFrame: 0, endFrame: RATE },
      }],
    }],
  };
  // Crossfade handoff on real OfflineAudioContext: zero silent slices across noon -> dawn.
  const fade = WORLD_AMBIENCE_TUNING.crossfadeSeconds;
  const totalSec = 0.6 + fade + 0.4;
  const ctx = new OfflineAudioContext(1, Math.ceil(RATE * totalSec), RATE);
  THREE.AudioContext.setContext(ctx);
  const listener = new THREE.AudioListener();
  const service = createSoundService({ scene: new THREE.Scene(), audioListener: listener }, async () => manifest, fetch);
  const limit = LOOK_QUALITY_TIERS.mobile.ambientVoicesMax;
  const emitters = Array.from({ length: limit }, (_, i) => ({
    preset: 'river_flow',
    stageMask: 3,
    gainScale: 1,
    seed: String(i),
    enclosure: -1,
    shape: 'point' as const,
    position: [0, 0, 0] as const,
  }));
  const baseLayer = { sound: 'tone', gain: 1, stageMask: 2, innerRadius: 4, outerRadius: 20, rainCoupling: 0, windCoupling: 0 };
  const player = await createWorldAmbience(
    service.ambience!,
    { emitters, beds: [], enclosures: [], presets: { river_flow: { layers: [baseLayer, { ...baseLayer, stageMask: 1, gain: 0.4 }] } } },
    'mobile',
  );
  if (!player) throw new Error('Expected crossfade player');
  let peak = 0;
  player.update(undefined, 'noon', 0, 0);
  peak = Math.max(peak, service.stats().active);
  const stepHz = 20;
  const steps = Math.floor(totalSec * stepHz);
  const pauses = Array.from({ length: steps - 1 }, (_, i) => ctx.suspend((i + 1) / stepHz));
  const rendering = ctx.startRendering();
  for (let i = 0; i < pauses.length; i++) {
    await pauses[i];
    const t = (i + 1) / stepHz;
    player.update(undefined, t >= 0.6 ? 'dawn' : 'noon', 0, 0);
    peak = Math.max(peak, service.stats().active);
    await ctx.resume();
  }
  const buf = await rendering;
  player.dispose();
  const pcm = buf.getChannelData(0);
  let minRms = Infinity;
  const slices = 10;
  for (let s = 0; s < slices; s++) {
    const a = Math.floor((0.6 + (fade * s) / slices) * RATE);
    const b = Math.floor((0.6 + (fade * (s + 1)) / slices) * RATE);
    minRms = Math.min(minRms, rmsWindow(pcm, a, b));
  }
  const endRms = rmsWindow(pcm, Math.floor((0.6 + fade + 0.1) * RATE), Math.floor((totalSec - 0.05) * RATE));

  // Anchored reuse & failed-start cleanup on real Web Audio context.
  const pool = service.ambience!;
  const clips = await pool.prepare(new Set(['tone']));
  const clip = clips.get('tone')!;
  const voice = pool.start(clip, pool.listener.getInput(), true);
  voice.audio.position.set(7, 2, -4);
  voice.release();
  const anchor = new THREE.Object3D();
  anchor.position.set(-4, 3, 10);
  await service.play('tone', anchor);
  const worldPos = voice.audio.getWorldPosition(new THREE.Vector3());
  const anchorMatched = anchor.children[0] === voice.audio && worldPos.equals(anchor.position);

  const bus = pool.listener.getInput();
  const other = pool.start(clip, bus, true);
  const before = service.stats().active;
  let threw = false;
  try {
    pool.start(clip, {} as unknown as AudioNode, true);
  } catch {
    threw = true;
  }
  const failedStartPreserved = threw && service.stats().active === before && other.playing();
  service.dispose();
  if (service.stats().active !== 0) throw new Error('Leaked audio voice after service dispose');
  return { crossfadeMinRms: minRms, crossfadeEndRms: endRms, crossfadePeak: peak, anchorMatched, failedStartPreserved };
}

export async function run(data: { wire: any; assets: any }) {
  const mix = await renderTravel(data);
  const river = await renderTravel(data, 'river_flow');
  const wind = await renderTravel(data, 'wind_open');
  const limit = LOOK_QUALITY_TIERS.balanced.ambientVoicesMax;
  const emitters = Array.from({ length: limit * 3 }, (_, i) => ({
    ...data.wire.emitters[i % data.wire.emitters.length],
    seed: String(i),
  }));
  const stress = await renderTravel({ ...data, wire: { ...data.wire, emitters } });
  const extra = await runCrossfadeAndPool();
  return {
    mix: stopStereoRms(mix.buffer),
    river: stopStereoRms(river.buffer),
    wind: stopStereoRms(wind.buffer),
    stressPeak: stress.peak,
    stressLimit: limit,
    ...extra,
  };
}
`;

const runAudioChecks = async (): Promise<void> => {
  const report = await runBrowserModule<AmbienceAudioReport, ReturnType<typeof renderFixture>>(
    BROWSER_PROBE,
    renderFixture(),
    path.resolve(__dirname, '../support'),
  );
  // Every stop produces non-silent stereo waveform in the mix.
  for (const [i, [l, r]] of report.mix.entries()) {
    assert.ok(l > 0.002 && r > 0.002, `stop ${i} silent mix: [${l}, ${r}]`);
  }
  // River at x=0 pans right when listener is at x=-4 and left when listener is at x=4.
  assert.ok(
    report.river[0]![1] > report.river[0]![0] * 1.15,
    `river right pan at x=-4: ${report.river[0]}`,
  );
  assert.ok(
    report.river[1]![0] > report.river[1]![1] * 1.15,
    `river left pan at x=4: ${report.river[1]}`,
  );
  // Outdoor wind bed attenuates sharply when entering the indoor enclosure at x=54.
  const outdoorWind = (report.wind[0]![0] + report.wind[0]![1]) * 0.5;
  const indoorWind = (report.wind[3]![0] + report.wind[3]![1]) * 0.5;
  assert.ok(outdoorWind > 0.002, `outdoor wind audible: ${outdoorWind}`);
  assert.ok(
    indoorWind < outdoorWind * 0.5,
    `indoor enclosure attenuates outdoor wind (${indoorWind} vs ${outdoorWind})`,
  );
  // Stress emitters respect the quality tier voice cap.
  assert.equal(report.stressPeak, report.stressLimit);
  // Crossfade handoff keeps continuous non-zero signal and settles at dawn target level.
  assert.ok(report.crossfadeMinRms > 0.02, `crossfade dropout: ${report.crossfadeMinRms}`);
  assert.ok(report.crossfadeEndRms > 0.02, `crossfade dawn silent: ${report.crossfadeEndRms}`);
  assert.equal(
    report.crossfadePeak,
    LOOK_QUALITY_TIERS.mobile.ambientVoicesMax,
    `crossfade voice cap: ${report.crossfadePeak}`,
  );
  assert.equal(report.anchorMatched, true, 'released voice reuses cleanly on new Object3D anchor');
  assert.equal(report.failedStartPreserved, true, 'failed voice start cleans up without leaks');

  // Weather rule diagnostics, compiled world ambient presets, environment SSOT & WebGL2 ambientFade.
  const file = 'weather.ashfox';
  const resolveWeather = (rule: string, disabled = false) => {
    const src = STD_AMBIENT_SOURCE.replace('effect = rain;', rule).replace('#e8ff7a', '#cc1188');
    const wx = disabled ? src.replace('precipitation = rain;', 'precipitation = none;') : src;
    return testWorldAmbient(file, new Map([[STD_AMBIENT_PATH, wx]]));
  };
  for (const rule of ['effect = firefly;', 'effect = chimney_smoke;', 'effect = unknown;']) {
    assert.throws(
      () => resolveWeather(rule, rule === 'effect = firefly;'),
      (error) => {
        assert.ok(error instanceof WorldInputError);
        const start = STD_AMBIENT_SOURCE.indexOf('effect = rain;') + rule.indexOf('= ') + 2;
        assert.equal(error.diagnostics[0]?.location?.span?.start.offset, start);
        return true;
      },
    );
  }
  const terrain = parseWorldSource(
    `ashfox 1\nworld weather_test {\n  terrain { size = 128u; chunk_size = 64u; seed = 43; sea_level = 0; hydrology { rivers = 0; lakes = false; } }\n  region mainland { landform = continent; at = (0, 0); radius = 58; elevation = 32; climate = temperate; blend = 12; }\n}`,
    file,
  );
  for (const effect of ['rain', 'firefly'] as const) {
    const world = compileWithStdLook(
      terrain,
      { file, structures: new Map() },
      resolveWeather(`effect = ${effect};`),
    );
    const manifest = JSON.parse(buildWorldManifestJson(world, [], false, []));
    readWorldManifest(manifest);
    const state: typeof world.worldState = manifest.worldState;
    assert.equal(state.weatherPresets.find((w) => w.preset === 'rain')?.precipPreset, effect);
    assert.equal(state.weatherPresets.find((w) => w.preset === 'clear')?.precipPreset, null);
    assert.ok(state.life?.ambientPresets?.splash);
    const expected = effect === 'rain' ? ALL_STD_PRESETS.rain!.colorStart : '#cc1188';
    assert.equal(state.life.ambientPresets[effect]?.colorStart, expected);
    assert.equal(Boolean(state.life.ambientPresets.rain), effect === 'rain');
    const wetness = new WetnessController();
    wetness.setWetness({ rainIntensity: 1 });
    const controller = createWorldWeatherController(new THREE.Group(), {
      wetness,
      worldState: state,
    });
    controller.update(0.016, 'noon');
    const mesh = controller.group.children[0];
    assert.ok(mesh instanceof THREE.Mesh && mesh.material instanceof THREE.ShaderMaterial);
    assert.equal(mesh.material.uniforms.uMode.value, 0);
    assert.equal(mesh.material.uniforms.uColor.value.getHexString(), expected.slice(1));
    controller.dispose();
    assert.equal(controller.group.children.length, 0);
  }
  assert.equal(
    fs.existsSync(path.resolve(__dirname, '../../../library/sdk/content/environment.ts')),
    false,
  );
  assert.deepEqual(environment, projectSdkEnvironment(repoSource()));

  const gdRuntime = generateRuntimeSdk('godot', []).find(
    (f) => f.fileName === 'ashfox_runtime.gd',
  )!.content;
  const shader = JSON.parse(
    gdRuntime.split('const PARTICLE_SOURCE := ')[1]!.split('\n')[0]!,
  ) as string;
  const fadeFn = shader.match(/float ambientFade\([^)]*\)\s*\{[^}]+\}/)![0];
  const expectedFade = [1, 0.84375, 0.5, 0.15625, 0];
  const fadeProbes = expectedFade.map(
    (_, i) =>
      `vec4(ambientFade(vec3(${51 + 12 * i}.0, 1.0, 0.0), vec3(1.0, 0.0, 0.0), vec3(2.0, 2.0, 1.0), vec2(48.0, 96.0)), 0.0, 0.0, 1.0)`,
  );
  const [fadeRows] = await runWebgl2Probes([
    {
      label: 'ambient-fade',
      glsl: fadeFn,
      main: probeSwitch(fadeProbes),
      count: fadeProbes.length,
    },
  ]);
  expectedFade.forEach((exp, i) => assert.ok(Math.abs(fadeRows![i]![0] - exp) < 1e-5));
  console.log(
    'sdkambience: pure mixer, weather rules, WebGL2 ambientFade + 48kHz OfflineAudioContext verified',
  );
};

registerTest(runAudioChecks());

// Set ASHFOX_AMBIENCE_PAGE=/tmp/path.html and open the resulting file in Chrome.
if (process.env.ASHFOX_AMBIENCE_PAGE) {
  require('../support/ambpage').writeAmbiencePage(process.env.ASHFOX_AMBIENCE_PAGE);
}
