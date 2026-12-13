import assert from 'node:assert/strict';
import { buildGodotWire } from '../../src/sdk/godot/worldWire';
import { AMBIENT_PRESET_RULES } from '../../../../packages/library/sdk/spec/ambient';
import { ALL_STD_PRESETS } from '../support/worldparticles';
import { rainGrid } from '../support/nativewire/godotrain';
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

const surviving = (count: number, limit?: number) =>
  godotAmbient(
    gdRuntime,
    {
      ambientPresets: { firefly: ALL_STD_PRESETS.firefly, rain: ALL_STD_PRESETS.rain },
      ambientEmitters: [
        ...Array(257).fill({ ...box, preset: 'rain', seed: 'weather_rain_rain' }),
        ...Array.from({ length: count }, (_, i) => ({ ...box, seed: String(i) })),
      ],
    },
    'rain',
    limit,
  );
const retired = surviving(0);
assert.equal(retired.error, '');
assert.deepEqual(retired.images, []);
assert.equal(retired.uploads, 0);
for (const n of [128, 129]) {
  const result = surviving(n);
  assert.equal(result.error, '');
  assert.deepEqual(result.images, [[1024, Math.ceil(n / 128)]]);
  assert.equal(result.uploads, 1);
  assert.equal(result.pixels.length, n * 8 - 1);
  assert.deepEqual(
    result.visible,
    Array.from({ length: n }, (_, i) => i),
  );
}
const oversized = surviving(128, 1023);
assert.match(oversized.error, /texture limit/);
assert.deepEqual(oversized.images, []);
assert.equal(oversized.uploads, 0);

let replacement: number | null | undefined;
const sample = (x: number, z: number) => {
  if (replacement !== undefined && x >= 0 && x < 8 && z >= 0 && z < 8) return replacement;
  return x > 64 || z > 64 ? null : Math.sin(x) * 3 + Math.cos(z) * 2;
};
const grid = rainGrid(gdRuntime, sample);
function compare(x: number, z: number, reads: number) {
  const actual = grid.sync(x, z);
  assert.equal(actual.reads, reads);
  assert.equal(actual.uploads, Number(reads > 0));
  const cold = rainGrid(gdRuntime, sample);
  Object.assign(cold.metadata, grid.metadata);
  assert.deepEqual(actual.data, cold.sync(x, z).data);
  return actual;
}
compare(0, 0, 4096);
grid.invalidate(15, 15);
assert.equal(compare(0, 0, 0).writes, 0);
assert.equal(compare(0.5, 0, 64).writes, 192);
compare(0.5, -0.5, 64);
compare(-1, 1, 4096 - 61 * 61);
for (replacement of [3.7, null, 20.12345678, -18.7654321, undefined]) {
  grid.invalidate(8, 8);
  grid.invalidate(8, 8);
  compare(-1, 1, 16 * 16);
}
grid.invalidate(8, 8);
compare(20, 1, 42 * 64 + 8 * 16);
compare(-90, -70, 4096);
for (let i = 0; i < 12; i++) {
  const { data } = grid.sync(100 + i * 32, 100);
  assert.ok(data.every((value) => value === 0));
}
assert.equal(Object.keys(grid.grids).length, 0);
compare(0, 0, 4096);
grid.metadata['8_8'] = {
  boxColliders: [{ minX: 0, minZ: 0, cellSize: 8, cols: 1, rows: 1, maxTopY: [7] }],
};
grid.invalidate(8, 8);
const roof = compare(0, 0, 256);
assert.equal(Object.keys(grid.grids).length, 1);
assert.match(gdRuntime, /_chunks\.erase\(key\)\s+_shelter_grids\.erase\(key\)/);
delete grid.grids['8_8'];
delete grid.metadata['8_8'];
grid.invalidate(8, 8);
assert.notDeepEqual(compare(0, 0, 256).data, roof.data);
