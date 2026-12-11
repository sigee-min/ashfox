import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseWorldSource, validateAssetDeclarations } from '@ashfox/engine-core';
import { WORLD_WEATHER_PRESETS } from '@ashfox/engine-core/exports/worldSdk';
import {
  DEFAULT_VIEW,
  resolveWorldObservationLook,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';
import { assertWorldWeatherOptions } from '../../src/observe/weather';
import { buildPreviewView } from '../../src/observe/worldView';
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

const rejectViews = (worldPath: string): void => {
  const cases = [
    ['top_rain', /does not support weather, wetness, rain, or reflections/],
    ['wet_ssr', /does not support reflections = "ssr"/],
    ['dry_puddle', /requires positive wetness/],
  ] as const;
  const out = path.join(path.dirname(worldPath), 'views');
  const viewArgs = cases.flatMap(([view]) => ['--view', view]);
  const result = runCli('render', worldPath, ...viewArgs, '--output', out);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const reply = JSON.parse(result.stdout + result.stderr);
  assert.equal(reply.error.code, 'observe.option');
  assert.match(reply.error.message, cases[0][1]);
  assert.ok(!fs.existsSync(out), 'invalid weather batch must not emit a partial frame');

  // The CLI stops at the first invalid view. Check every declared option set at its validator.
  const source = parseWorldSource(fs.readFileSync(worldPath, 'utf8'), worldPath);
  const { previews } = validateAssetDeclarations(
    'world',
    source.outputs,
    source.previews,
    worldPath,
  );
  for (const [view, diagnostic] of cases) {
    const preview = previews.find((spec) => spec.name === view);
    assert.ok(preview, `expected fixture view ${view}`);
    assert.throws(() => assertWorldWeatherOptions('world', buildPreviewView(preview)), {
      code: 'observe.option',
      message: diagnostic,
    });
  }
};

const runTests = async (): Promise<void> => {
  testLookResolution();
  testWeatherValidation();
  await withWeatherWorld(rejectViews);
};

runTests()
  .then(() => {
    console.log('world weather options cli test ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
