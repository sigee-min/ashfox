// Browser entry for the optional sdkambience.test.ts evidence render.
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WORLD_AMBIENCE_TUNING } from '../../../../packages/library/sdk/spec/ambience';
import * as THREE from 'three';
import { createSoundService } from '../../../../packages/library/sdk/three/core/soundPool';
import { createWorldAmbience } from '../../../../packages/library/sdk/three/core/worldAmbience';
import { encodeWav } from '../../../audio-core/src/wav';

const rate = 48000;
const stops = [-4, 4, 39, 54, 39];
const seconds = 2;

function stereoRms(buffer) {
  return stops.map((_, i) =>
    [0, 1].map((channel) => {
      const samples = buffer.getChannelData(channel);
      let sum = 0;
      const end = (i + 1) * seconds * rate;
      for (let n = end - rate; n < end; n++) sum += samples[n] ** 2;
      return Math.sqrt(sum / rate).toFixed(6);
    }),
  );
}

// Observe the actual Web Audio bus in the isolated outdoor render.
function probeBed(context) {
  const filters = [];
  const create = context.createBiquadFilter.bind(context);
  context.createBiquadFilter = () => {
    const filter = create();
    const connect = filter.connect.bind(filter);
    filter.connect = (gain) => {
      filters.push({ filter, gain });
      return connect(gain);
    };
    return filter;
  };
  return () => {
    if (filters.length !== 1) throw Error('Expected one shared bed filter');
    const [{ filter, gain }] = filters;
    return {
      time: context.currentTime,
      hz: filter.frequency.value,
      db: 20 * Math.log10(gain.gain.value),
    };
  };
}

async function travel(context, camera, player, service, probe) {
  const timings = [];
  let peak = 0;
  let indoor;
  const tick = (x) => {
    camera.position.x = x;
    camera.updateMatrixWorld();
    const start = performance.now();
    player.update(camera, 'noon', 0, 0.5);
    timings.push(performance.now() - start);
    if (
      probe &&
      !indoor &&
      context.currentTime >= 3 * seconds + WORLD_AMBIENCE_TUNING.crossfadeSeconds
    )
      indoor = probe();
    peak = Math.max(peak, service.stats().active);
  };
  tick(stops[0]);
  const steps = stops.length * seconds * 60;
  const pauses = Array.from({ length: steps - 1 }, (_, i) => context.suspend((i + 1) / 60));
  const rendered = context.startRendering();
  for (const [i, pause] of pauses.entries()) {
    await pause;
    tick(stops[Math.floor((i + 1) / (seconds * 60))]);
    await context.resume();
  }
  const buffer = await rendered;
  const p95 = timings.sort((a, b) => a - b)[Math.floor(steps * 0.95)];
  return { buffer, p95, peak, indoor };
}

async function render({ wire, assets }, preset) {
  const context = new OfflineAudioContext(2, rate * seconds * stops.length, rate);
  THREE.AudioContext.setContext(context);
  const audioListener = new THREE.AudioListener();
  const camera = new THREE.PerspectiveCamera();
  audioListener.setMasterVolume(0.25);
  camera.add(audioListener);
  const service = createSoundService({ audioListener }, async () => ({ assets }), fetch);
  const presets = preset ? { [preset]: wire.presets[preset] } : wire.presets;
  const player = await createWorldAmbience(service.ambience, { ...wire, presets }, 'balanced');
  const probe = preset === 'wind_open' ? probeBed(context) : undefined;
  const result = await travel(context, camera, player, service, probe);
  player.dispose();
  if (service.stats().active) throw Error('Leaked audio voice');
  service.dispose();
  return result;
}

function download(buffer) {
  const pcm = new Float64Array(buffer.length * 2);
  for (const channel of [0, 1]) {
    buffer.getChannelData(channel).forEach((v, i) => {
      pcm[i * 2 + channel] = v;
    });
  }
  const url = URL.createObjectURL(new Blob([encodeWav(pcm, rate, 2)], { type: 'audio/wav' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'ambience.wav';
  link.textContent = 'Download ambience.wav';
  document.body.append(link);
}

async function run() {
  const data = window.ambienceFixture;
  const { buffer, p95, peak } = await render(data);
  let indoor;
  const table = { mix: stereoRms(buffer) };
  for (const preset of Object.keys(data.wire.presets)) {
    const stem = await render(data, preset);
    if (stem.indoor) indoor = stem.indoor;
    table[preset] = stereoRms(stem.buffer);
  }
  const limit = LOOK_QUALITY_TIERS.balanced.ambientVoicesMax;
  const emitters = Array.from({ length: limit * 3 }, (_, i) => ({
    ...data.wire.emitters[i % data.wire.emitters.length],
    seed: String(i),
  }));
  const stress = await render({ ...data, wire: { ...data.wire, emitters } });
  if (stress.peak !== limit) throw Error('Voice budget mismatch');
  document.querySelector('pre').textContent = JSON.stringify(
    { stops, table, p95, peak, indoor, stressPeak: stress.peak, stressP95: stress.p95 },
    null,
    2,
  );
  download(buffer);
}
run().catch((error) => {
  document.querySelector('pre').textContent = error.stack;
});
