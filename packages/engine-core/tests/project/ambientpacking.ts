import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import { WORLD_AMBIENT_TUNING as tuning } from '../../../library/sdk/spec/ambient';
import {
  readWorldManifest,
  type WorldAmbientEmitter,
} from '../../../library/sdk/spec/worldManifest';
import { createWorldParticlesController } from '../../../library/sdk/three/adapters/v185';
import { godotAmbient } from '../support/nativewire/godotambient';
import { ALL_STD_PRESETS } from '../support/worldparticles';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const runtime = generateRuntimeSdk('godot').find(
  (f) => f.fileName === 'ashfox_runtime.gd',
)!.content;
const unity = generateRuntimeSdk('unity@v6')
  .map((f) => f.content)
  .join('\n');
assert.ok(unity.includes(JSON.stringify(JSON.stringify(tuning))));
assert.match(unity, /Mathf.Sqrt\(area \/ tuning.volumeAreaM2\)/);
assert.match(unity, /Mathf.FloorToInt\(Mathf.Clamp\(demand, 1f, cap\) \+ 0.5f\)/);
assert.match(unity, /RecordError\(list\[i\], WeatherPreset,/);
assert.match(runtime, /err = _weather_error\(state\)/);
assert.match(
  runtime,
  /func _dispose_ambient\(\)[\s\S]*?_vfx_presets = \{\}\s+_weather_effects.clear\(\)/,
);

const rain = { preset: 'rain', precipPreset: 'rain' };
const life = { ambientPresets: { rain: ALL_STD_PRESETS.rain }, ambientEmitters: [] };
for (const row of [rain, { ...rain, precipKind: null }, { ...rain, precipKind: 'hail' }]) {
  const weatherPresets = [{ precipKind: 'none' }, row];
  const worldState = { weatherPresets };
  const manifest = {
    ...WORLD_WIRE_FIXTURE,
    id: 'rain',
    size: 128,
    chunkSize: 64,
    chunksPerAxis: 2,
    chunks: [],
    worldState,
  };
  const gd = godotAmbient(runtime, life, 'rain', 16384, 96, weatherPresets);
  assert.match(gd.error, /worldState\.weatherPresets\[1\].*precipKind/);
  assert.throws(() => readWorldManifest(manifest), {
    name: 'TypeError',
    message: 'World manifest: ' + gd.error,
  });
  assert.deepEqual(gd.weatherEffects, {});
}

const presets = { firefly: { ...ALL_STD_PRESETS.firefly!, spawnRate: 5, lifetime: 1 } };
const base = { preset: 'firefly', stageMask: 15, rateScale: 1, seed: 'test' } as const;
function check(item: WorldAmbientEmitter, expected: number) {
  const gd = godotAmbient(runtime, { ambientEmitters: [item], ambientPresets: presets }, 'clear');
  assert.equal(gd.error, '');
  if (item.shape === 'point') assert.equal(gd.pixels[1]![0], tuning.pointRadiusM);
  const three = createWorldParticlesController(new THREE.Group(), [item], { presets });
  three.update(0, 'noon');
  assert.equal(three.getStats().visibleParticles, expected);
  three.dispose();
  assert.equal(gd.frame(0, 0).rows[0]?.y, expected);
  assert.deepEqual(gd.frame(0, 0).writes, []);
  assert.deepEqual(gd.frame(0, 0, 0).rows, []);
  assert.equal(gd.frame(0, 0).rows[0]?.y, expected);
}
const point = { ...base, shape: 'point', position: [0, 0, 0] } as const;
check({ ...point, rateScale: 0.5 }, 3);
check({ ...point, rateScale: 1000 }, tuning.pointParticleCap);
for (const shape of ['box', 'surface'] as const) {
  const box = { ...base, shape, min: [0, 0, 0] } as const;
  check({ ...box, max: [1, 1, 1] }, 5 * tuning.volumeScaleMin);
  const width = Math.sqrt(tuning.volumeAreaM2) * 2;
  check({ ...box, max: [width, 1, width] }, 10);
  check({ ...box, max: [256, 1, 256] }, 5 * tuning.volumeScaleMax);
  check({ ...box, max: [256, 1, 256], rateScale: 1000 }, tuning.volumeParticleCap);
}
const hot = runtime.slice(
  runtime.indexOf('func _ambient_streams('),
  runtime.indexOf('func ambient_stats('),
);
assert.ok(hot.includes('func update_ambient('));
assert.doesNotMatch(hot, /\.keys\(\)|\.values\(\)|\{\}|\[\]|_vfx_stats =/);
