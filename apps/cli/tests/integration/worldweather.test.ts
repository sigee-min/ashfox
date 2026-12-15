import { commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { environment } from '@ashfox/engine-core/exports/worldSdk';
import {
  DEFAULT_VIEW,
  resolveWorldObservationLook,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';
import { assertWorldWeatherOptions } from '../../src/observe/weather';
import { withWeatherWorld } from './support/worldweather';

const testLookResolution = (): void => {
  assert.deepEqual(resolveWorldObservationLook({}), {
    quality: 'high',
    weather: 'clear',
    wetness: 0,
    rain: 0,
  });
  assert.deepEqual(resolveWorldObservationLook({ weather: 'rain' }), {
    quality: 'high',
    weather: 'rain',
    wetness: environment.profiles.rain.precipIntensity,
    rain: environment.profiles.rain.precipIntensity,
  });
  assert.deepEqual(
    resolveWorldObservationLook({
      weather: 'clear',
      wetness: 0.5,
      rain: 0,
    }),
    { quality: 'high', weather: 'clear', wetness: 0.5, rain: 0 },
  );
  assert.deepEqual(resolveWorldObservationLook({ weather: 'snowstorm' }), {
    quality: 'high',
    weather: 'snowstorm',
    wetness: 0,
    rain: 0,
  });
};

const testWeatherValidation = (): void => {
  assert.doesNotThrow(() => assertWorldWeatherOptions('world', { ...DEFAULT_VIEW, camera: 'top' }));
  assert.doesNotThrow(() =>
    assertWorldWeatherOptions('world', {
      ...DEFAULT_VIEW,
      weather: 'rain',
      wetness: 0.6,
      rain: 0.8,
    }),
  );
  const topRejectCases: readonly Partial<ViewOptions>[] = [
    { weather: 'rain' },
    { wetness: 0.4 },
    { rain: 0.5 },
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

const rejectSingleView = async (
  worldPath: string,
  view: string,
  diagnostic: RegExp,
): Promise<void> => {
  const outDir = path.join(path.dirname(worldPath), `single-${view}`);
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `${view}.png`);
  const result = await commandOutput(['render', worldPath, '--view', view, '--output', out], {
    timeout: 300000,
  });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const reply = JSON.parse(result.stdout + result.stderr);
  assert.equal(reply.error.code, 'observe.option');
  assert.match(reply.error.message, diagnostic);
  assert.ok(!fs.existsSync(out), `${view} must not emit a partial frame`);
  assert.deepEqual(
    fs.readdirSync(outDir),
    [],
    `${view} must not emit any output file into ${outDir}`,
  );
};

const rejectViews = async (worldPath: string): Promise<void> => {
  const cases = [['top_rain', /does not support weather, wetness, or rain/]] as const;
  const out = path.join(path.dirname(worldPath), 'views');
  const viewArgs = cases.flatMap(([view]) => ['--view', view]);
  const result = await commandOutput(['render', worldPath, ...viewArgs, '--output', out], {
    timeout: 300000,
  });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const reply = JSON.parse(result.stdout + result.stderr);
  assert.equal(reply.error.code, 'observe.option');
  assert.match(reply.error.message, cases[0][1]);
  assert.ok(!fs.existsSync(out), 'invalid weather batch must not emit a partial frame');

  await rejectSingleView(worldPath, 'top_rain', cases[0][1]);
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
