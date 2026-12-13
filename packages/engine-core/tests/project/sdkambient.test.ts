import assert from 'node:assert/strict';
import { buildGodotWire } from '../../src/sdk/godot/worldWire';
import { AMBIENT_PRESET_RULES } from '../../../../packages/library/sdk/spec/ambient';
import { ALL_STD_PRESETS } from '../support/worldparticles';
import { godotAmbient } from '../support/nativewire/godot';
import { generateRuntimeSdk } from '../../src';

const gdRuntime = generateRuntimeSdk('godot', []).find(
  (f) => f.fileName === 'ashfox_runtime.gd',
)!.content;
const box = {
  preset: 'firefly',
  shape: 'box',
  min: [0, 0, 0],
  max: [1, 1, 1],
  rateScale: 1,
  stageMask: 15,
};
// A retired row must consume neither a texture slot nor a visible bin.
const indexed = godotAmbient(
  gdRuntime,
  {
    ambientPresets: { firefly: ALL_STD_PRESETS.firefly, rain: ALL_STD_PRESETS.rain },
    ambientEmitters: [
      { ...box, preset: 'rain', seed: 'weather_rain_rain' },
      { ...box, seed: 'weather__firefly' },
    ],
  },
  'rain',
);
assert.equal(indexed.error, '');
assert.deepEqual(indexed.visible, [0]);
assert.deepEqual(indexed.pixels[6]!.slice(0, 2), [0.05, 0.18]);
assert.equal(indexed.pixels.length, 7);

// Extend only the projected catalog, leaving the runtime implementation unchanged.
const wire = buildGodotWire({
  drift: {
    motion: { initSpeedY: -3.75, spreadSpeed: 0.625 },
    weather: 'snowstorm',
    requiresRadius: true,
  },
  ...AMBIENT_PRESET_RULES,
});
const customRuntime = gdRuntime.replace(buildGodotWire(), () => wire);
assert.notEqual(customRuntime, gdRuntime);
const point = {
  preset: 'drift',
  shape: 'point',
  position: [0, 0, 0],
  seed: 'fresh',
  rateScale: 1,
  stageMask: 15,
};
const drift = (item: object, weather = 'snowstorm') =>
  godotAmbient(
    customRuntime,
    { ambientPresets: { drift: ALL_STD_PRESETS.snow }, ambientEmitters: [item] },
    weather,
  );
assert.match(drift(point).error, /radius/);
assert.match(drift({ ...box, preset: 'drift', seed: 'fresh', radius: 2 }).error, /radius/);
const valid = { ...point, radius: 2 };
const packed = drift(valid);
assert.equal(packed.error, '');
assert.deepEqual(packed.pixels[1]!.slice(0, 3), [2, 2, 2]);
assert.deepEqual(packed.pixels[6]!.slice(0, 2), [-3.75, 0.625]);
assert.deepEqual(packed.visible, [0]);
assert.deepEqual(drift(valid, 'rain').visible, []);
