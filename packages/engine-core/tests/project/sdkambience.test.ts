import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { environment } from '../../../library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WetnessController } from '../../../../packages/library/sdk/spec/wetness';
import { createWorldWeatherController } from '../../../../packages/library/sdk/three/adapters/v185';
import { projectSdkEnvironment } from '../../src/compiler/world/ambientDesign';
import { worldContent } from '../../../library/sdk/content/worldLife';
import { openRegionalWorld } from '../../src/export/targets/gltf/world/regional/open';
import type { AshfoxWorldStateMeta } from '../../../../packages/library/sdk/three/core/worldTypes';
import { WorldInputError } from '../../src/project/world/failure';
import { WORLD_AMBIENCE_TUNING } from '../../../../packages/library/sdk/spec/ambience';
import { renderFixture } from '../support/ambpage';
import { probeSwitch, runBrowserModule, runWebgl2Probes } from '../support/chromeHarness';
import { ambientSpec } from '../support/defaults';
import { repoSource, testWorldAmbient } from '../support/look';
import { registerTest } from '../support/pending';
import { regionalSource } from '../support/regionalworld';
import { ALL_STD_PRESETS, STD_AMBIENT_PATH, STD_AMBIENT_SOURCE } from '../support/worldparticles';

// Real fixed-rate (48 kHz) OfflineAudioContext execution in headless Chrome.
interface AmbienceAudioReport {
  readonly mix: readonly (readonly [number, number])[];
  readonly river: readonly (readonly [number, number])[];
  readonly wind: readonly (readonly [number, number])[];
  readonly stressPeak: number;
  readonly stressLimit: number;
  readonly crossfadeMinRms: number;
  readonly crossfadeEndRms: number;
  readonly crossfadePeak: number;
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
  const manifest = { format: GAME_ASSETS_FORMAT, version: GAME_ASSETS_VERSION, assets: data.assets };
  const service = createSoundService({ audioListener: listener, manifest }, async () => manifest, fetch);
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
  const heard: string[] = [];
  const service = createSoundService({ scene: new THREE.Scene(), audioListener: listener, manifest,
    onSoundPlay: ({variant}) => heard.push(variant.id) }, async () => manifest, fetch);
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

  const anchor = new THREE.Object3D();
  const tone = manifest.assets[0].variants[0];
  manifest.assets.push({ ...manifest.assets[0], id: 'hit', variants: ['a','b','c'].map(id =>
    ({ ...tone, id, playback: { kind: 'oneshot' } })) });
  const strike = (tick: number, priority = 1, variant?: string) =>
    service.play('hit', anchor, anchor, { tick, priority, variant, category: 'Impact',
      concurrency: 2, seed: 42, cooldownTicks: 1 });
  await strike(0);
  service.invalidate();
  await strike(0);
  await strike(1);
  await strike(2, 0);
  await strike(2);
  await strike(3);
  await strike(4, 2, 'c');
  if (new Set(heard.slice(0, 3)).size !== 3 || heard[2] === heard[3] || heard[4] !== 'c')
    throw new Error('Unexpected shuffle or explicit pick ' + heard);
  const { active, cooldown, refused, stolen } = service.stats();
  if (active !== 2 || cooldown !== 1 || refused !== 1 || stolen !== 3)
    throw new Error('Incorrect admission accounting ' + JSON.stringify(service.stats()));
  const stale = strike(5);
  await Promise.resolve();
  const late = strike(6);
  service.invalidate();
  manifest.assets[1].variants.splice(0, 2);
  await strike(5);
  await Promise.all([stale, late]);
  if (heard.length !== 7 || heard.at(-1) !== 'c' || service.stats().stolen !== 4 ||
      service.stats().active !== 2 || anchor.children.length !== 2)
    throw new Error('Stale reservation after reload ' + heard + JSON.stringify(service.stats()));
  const pending = strike(7);
  service.dispose();
  await pending;
  if (service.stats().active !== 0 || anchor.children.length || heard.length !== 7)
    throw new Error('Leaked audio voice after service dispose');
  return { crossfadeMinRms: minRms, crossfadeEndRms: endRms, crossfadePeak: peak };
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

  // Weather rule diagnostics, compiled world ambient presets, environment SSOT & WebGL2 ambientFade.
  const file = 'weather.ashfox';
  const ruled = (rule: string) =>
    STD_AMBIENT_SOURCE.replace('effect = rain;', rule).replace('#e8ff7a', '#cc1188');
  const resolveWeather = (rule: string, disabled = false) => {
    const src = ruled(rule);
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
  for (const effect of ['rain', 'firefly'] as const) {
    // The weather a regional world states, with the ambient module of the rule in the std's place.
    const { file: scene } = openRegionalWorld(
      regionalSource(
        {
          'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
            export terrain flat { base = 7m; relief = 4m; sea = 4m; top = ground.GrassTopSurface; } }`,
          'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 43; block = 1m;
            eye_above = 32m; travel = (64m, 64m); projection_scale = 107;
            terrain ground { preset = k.flat; size = (64m, 64m); }
            preview gate { at = (16m, 20m, 16m); target = (0m, 10m, 0m); } }`,
        },
        new Map([[ambientSpec, ruled(`effect = ${effect};`)]]),
      ),
      worldContent(),
    ).layOut().scene;
    const state: AshfoxWorldStateMeta = JSON.parse(JSON.stringify(scene.worldState));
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
  assert.deepEqual(environment, projectSdkEnvironment(repoSource(), [{ name: 'std' }]));
  console.log('sdkambience: pure mixer, weather rules + 48kHz OfflineAudioContext verified');
};

registerTest(runAudioChecks());
