import assert from 'node:assert/strict';
import { validateSinglePreview } from '../../src/project/directory/previewDecl';

const preview = (kind: 'world' | 'model' | 'structure', properties: Record<string, unknown>) =>
  validateSinglePreview(kind, { name: 'wx', properties }, new Set(), 'weather.ashfox');

const accepted = preview('world', {
  weather: 'rain',
  wetness: 0.6,
  rain: 1,
  reflections: 'puddle_env',
});
assert.equal(accepted.weather, 'rain');
assert.equal(accepted.wetness, 0.6);
assert.equal(accepted.rain, 1);
assert.equal(accepted.reflections, 'puddle_env');
for (const weather of ['clear', 'rain', 'snowstorm', 'ashfall']) {
  assert.equal(preview('world', { weather }).weather, weather);
}
for (const reflections of ['off', 'puddle_env', 'ssr']) {
  assert.equal(preview('world', { reflections }).reflections, reflections);
}
assert.equal(preview('world', { wetness: 0, rain: 0 }).wetness, 0);

for (const kind of ['model', 'structure'] as const) {
  for (const [key, value] of [
    ['weather', 'rain'],
    ['wetness', 0.5],
    ['rain', 0.5],
    ['reflections', 'ssr'],
  ] as const) {
    assert.throws(() => preview(kind, { [key]: value }), new RegExp(`${key} requires world asset`));
  }
}
assert.throws(() => preview('world', { weather: 'hail' }), /Invalid weather "hail"/);
assert.throws(() => preview('world', { reflections: 'mirror' }), /Invalid reflections "mirror"/);
assert.throws(() => preview('world', { wetness: 1.01 }), /Preview field wetness out of range/);
assert.throws(() => preview('world', { rain: -0.1 }), /Preview field rain out of range/);
assert.throws(() => preview('world', { rain: 'heavy' }), /Preview field rain out of range/);
assert.throws(() => preview('world', { wetnes: 0.5 }), /Unknown preview field "wetnes"/);

console.log('preview weather declaration tests ok');
