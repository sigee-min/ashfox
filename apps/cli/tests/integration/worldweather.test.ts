import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_VIEW,
  resolveWorldObservationLook,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';
import { assertWorldWeatherOptions } from '../../src/observe/weather';
import { runCli, runCliAsync } from './support/clispawn';
import { isPngBytes } from './support/greenvale';

const WEATHER_WORLD = `ashfox 1
world weather_probe {
  terrain {
    size = 64u;
    chunk_size = 64u;
    seed = 11;
  }
  preview dry_view {
    camera = perspective;
    azimuth = 35;
    elevation = 28;
    zoom = 1.1;
    width = 160;
    height = 100;
    weather = clear;
    wetness = 0;
    rain = 0;
  }
  preview wet_view {
    camera = perspective;
    azimuth = 35;
    elevation = 28;
    zoom = 1.1;
    width = 160;
    height = 100;
    weather = rain;
    wetness = 0.85;
    rain = 0.85;
    reflections = ssr;
  }
  preview top_rain {
    camera = top;
    width = 160;
    height = 100;
    weather = rain;
  }
  region valley {
    landform = continent;
    at = (0, 0);
    radius = 30;
    elevation = 18;
    climate = temperate;
  }
}
`;

const testLookResolution = (): void => {
  assert.deepEqual(resolveWorldObservationLook({}), {
    weather: 'clear',
    wetness: 0,
    rain: 0,
    reflections: 'puddle_env',
  });
  assert.deepEqual(resolveWorldObservationLook({ weather: 'rain' }), {
    weather: 'rain',
    wetness: 0.72,
    rain: 0.72,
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
  assert.deepEqual(resolveWorldObservationLook({ weather: 'snowstorm', reflections: 'ssr' }), {
    weather: 'snowstorm',
    wetness: 0,
    rain: 0,
    reflections: 'ssr',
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
      reflections: 'puddle_env',
    }),
  );
  const topRejectCases: readonly Partial<ViewOptions>[] = [
    { weather: 'rain' },
    { wetness: 0.4 },
    { rain: 0.5 },
    { reflections: 'ssr' },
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

const runTests = async (): Promise<void> => {
  testLookResolution();
  testWeatherValidation();

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-weather-'));
  try {
    const worldPath = path.join(temp, 'assets/worlds/weather_probe.ashfox');
    fs.mkdirSync(path.dirname(worldPath), { recursive: true });
    fs.writeFileSync(worldPath, WEATHER_WORLD, 'utf8');

    const topOut = path.join(temp, 'top-rain.png');
    const topRes = runCli('render', worldPath, '--view', 'top_rain', '--output', topOut);
    assert.notEqual(topRes.status, 0);
    assert.match(
      topRes.stdout + topRes.stderr,
      /does not support weather, wetness, rain, or reflections/,
    );

    const dryOut = path.join(temp, 'dry.png');
    const wetOut = path.join(temp, 'wet.png');
    const [dryRes, wetRes] = await Promise.all([
      runCliAsync('render', worldPath, '--view', 'dry_view', '--output', dryOut),
      runCliAsync('render', worldPath, '--view', 'wet_view', '--output', wetOut),
    ]);
    assert.equal(dryRes.status, 0, dryRes.stdout + dryRes.stderr);
    assert.equal(wetRes.status, 0, wetRes.stdout + wetRes.stderr);

    const dryPng = fs.readFileSync(dryOut);
    const wetPng = fs.readFileSync(wetOut);
    assert.ok(isPngBytes(dryPng), 'dry_view renders a PNG');
    assert.ok(isPngBytes(wetPng), 'wet_view renders a PNG');
    assert.deepEqual([dryPng.readUInt32BE(16), dryPng.readUInt32BE(20)], [160, 100]);
    assert.deepEqual([wetPng.readUInt32BE(16), wetPng.readUInt32BE(20)], [160, 100]);
    assert.notEqual(
      Buffer.compare(dryPng, wetPng),
      0,
      'dry_view and wet_view must render distinct frames',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

runTests()
  .then(() => {
    console.log('world weather observation cli test ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
