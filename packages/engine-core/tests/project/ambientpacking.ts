import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_AMBIENT_TUNING as tuning } from '../../../library/sdk/spec/ambient';
import { type WorldAmbientEmitter } from '../../../library/sdk/spec/ambient';
import { checkWorldWeather } from '../../../library/sdk/spec/ambientWire';
import { createWorldParticlesController } from '../../../library/sdk/three/adapters/v185';
import { ALL_STD_PRESETS } from '../support/worldparticles';

const rain = { preset: 'rain', precipPreset: 'rain' };
for (const row of [rain, { ...rain, precipKind: null }, { ...rain, precipKind: 'hail' }]) {
  const worldState = { weatherPresets: [{ precipKind: 'none' }, row] };
  assert.throws(() => checkWorldWeather(worldState), /worldState\.weatherPresets\[1\].*precipKind/);
}

const presets = {
  firefly: { ...ALL_STD_PRESETS.firefly!, spawnRate: 5, lifetime: 1 },
};
const base = {
  preset: 'firefly',
  stageMask: 15,
  rateScale: 1,
  seed: 'test',
} as const;
function check(item: WorldAmbientEmitter, expected: number) {
  const three = createWorldParticlesController(new THREE.Group(), [item], {
    presets,
  });
  three.update(0, 'noon');
  assert.equal(three.getStats().visibleParticles, expected);
  three.dispose();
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
