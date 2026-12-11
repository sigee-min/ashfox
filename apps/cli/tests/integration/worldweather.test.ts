import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WORLD_WEATHER_PRESETS } from '@ashfox/engine-core/exports/worldSdk';
import {
  DEFAULT_VIEW,
  resolveWorldObservationLook,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';
import { assertWorldWeatherOptions } from '../../src/observe/weather';
import { runCli } from './support/clispawn';
import { withWeatherWorld } from './support/worldweather';

const testLookResolution = (): void => {
  assert.deepEqual(resolveWorldObservationLook({}), {
    weather: 'clear',
    wetness: 0,
    rain: 0,
    reflections: 'off',
  });
  assert.deepEqual(resolveWorldObservationLook({ weather: 'rain' }), {
    weather: 'rain',
    wetness: WORLD_WEATHER_PRESETS.rain.precipIntensity,
    rain: WORLD_WEATHER_PRESETS.rain.precipIntensity,
    reflections: 'puddle_env',
  });
  assert.deepEqual(
    resolveWorldObservationLook({
      weather: 'clear',
      wetness: 0.5,
      rain: 0,
      reflections: 'off',
    }),
    { weather: 'clear', wetness: 0.5, rain: 0, reflections: 'off' },
  );
  assert.deepEqual(resolveWorldObservationLook({ weather: 'snowstorm' }), {
    weather: 'snowstorm',
    wetness: 0,
    rain: 0,
    reflections: 'off',
  });
  assert.throws(
    () => resolveWorldObservationLook({ wetness: 1, reflections: 'ssr' }),
    /does not support reflections = "ssr"/,
  );
  assert.throws(
    () => resolveWorldObservationLook({ weather: 'rain', wetness: 0, reflections: 'puddle_env' }),
    /requires positive wetness/,
  );
};

const testWeatherValidation = (): void => {
  assert.doesNotThrow(() => assertWorldWeatherOptions('world', { ...DEFAULT_VIEW, camera: 'top' }));
  assert.doesNotThrow(() =>
    assertWorldWeatherOptions('world', {
      ...DEFAULT_VIEW,
      weather: 'rain',
      wetness: 0.6,
      rain: 0.8,
      reflections: 'puddle_env',
    }),
  );
  const topRejectCases: readonly Partial<ViewOptions>[] = [
    { weather: 'rain' },
    { wetness: 0.4 },
    { rain: 0.5 },
    { reflections: 'off' },
  ];
  for (const overrides of topRejectCases) {
    assert.throws(
      () => assertWorldWeatherOptions('world', { ...DEFAULT_VIEW, camera: 'top', ...overrides }),
      /camera = "top"/,
    );
  }
  assert.throws(
    () => assertWorldWeatherOptions('model', { ...DEFAULT_VIEW, weather: 'rain' }),
    /require a world source/,
  );
  assert.throws(
    () => assertWorldWeatherOptions('world', { ...DEFAULT_VIEW, wetness: 1.2 }),
    /must be in \[0, 1\]/,
  );
};

const rejectView = (worldPath: string, view: string, diagnostic: RegExp): void => {
  const out = path.join(path.dirname(worldPath), `${view}.png`);
  const result = runCli('render', worldPath, '--view', view, '--output', out);
  assert.notEqual(result.status, 0);
  const reply = JSON.parse(result.stdout + result.stderr);
  assert.equal(reply.error.code, 'observe.option');
  assert.match(reply.error.message, diagnostic);
  assert.ok(!fs.existsSync(out), `${view} must not emit a partial frame`);
};

const runTests = async (): Promise<void> => {
  testLookResolution();
  testWeatherValidation();
  await withWeatherWorld((worldPath) => {
    rejectView(worldPath, 'top_rain', /does not support weather, wetness, rain, or reflections/);
    rejectView(worldPath, 'wet_ssr', /does not support reflections = "ssr"/);
    rejectView(worldPath, 'dry_puddle', /requires positive wetness/);
  });
};

runTests()
  .then(() => {
    console.log('world weather options cli test ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
