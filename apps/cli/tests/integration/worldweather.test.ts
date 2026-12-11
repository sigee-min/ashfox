import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { WORLD_WEATHER_PRESETS } from '@ashfox/engine-core/exports/worldSdk';
import {
  DEFAULT_VIEW,
  resolveWorldObservationLook,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';
import { assertWorldWeatherOptions } from '../../src/observe/weather';
import { runCli, runCliAsync } from './support/clispawn';

const perspective = (name: string, options: string): string => `
  preview ${name} {
    camera = perspective;
    position = (40, 32, 64);
    target = (0, 12, 0);
    width = 160;
    height = 100;
    ${options}
  }`;

const DRY_LOOK = 'weather = clear; wetness = 0; rain = 0;';
const WET_LOOK = 'weather = rain; wetness = 1; rain = 0.85;';
const TRANSPARENT_DRY = 'background = transparent; wetness = 0; rain = 0;';

const WEATHER_WORLD = `ashfox 1
world weather_probe {
  terrain {
    size = 64u;
    chunk_size = 32u;
    seed = 11;
    edge = landlocked;
    sea_level = -40;
    hydrology { rivers = 0; lakes = false; }
  }
  ${perspective('dry_view', DRY_LOOK)}
  ${perspective('wet_view', `${WET_LOOK} reflections = puddle_env;`)}
  ${perspective('wet_off', `${WET_LOOK} reflections = off;`)}
  ${perspective('wet_ssr', `${WET_LOOK} reflections = ssr;`)}
  ${perspective('dry_puddle', `${DRY_LOOK} reflections = puddle_env;`)}
  ${perspective('clear_transparent', `${TRANSPARENT_DRY} weather = clear;`)}
  ${perspective('snow_transparent', `${TRANSPARENT_DRY} weather = snowstorm;`)}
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

const capture = async (worldPath: string, view: string) => {
  const out = path.join(path.dirname(worldPath), `${view}.png`);
  const result = await runCliAsync('render', worldPath, '--view', view, '--output', out);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const image = decodePngBytesRgba(fs.readFileSync(out));
  assert.ok(image, `${view} renders a decodable PNG`);
  assert.deepEqual([image.width, image.height], [160, 100]);
  return image.rgba;
};

const assertForegroundDifference = (
  before: Uint8Array,
  after: Uint8Array,
  clearForeground: Uint8Array,
  label: string,
): void => {
  let foreground = 0;
  let changed = 0;
  for (let i = 0; i < before.length; i += 4) {
    if (clearForeground[i + 3] !== 255) continue;
    foreground++;
    const delta = [0, 1, 2].reduce((sum, c) => sum + Math.abs(before[i + c]! - after[i + c]!), 0);
    if (delta >= 5) changed++;
  }
  assert.ok(foreground > 100, 'fixture has visible opaque terrain');
  assert.ok(
    changed > foreground * 0.1,
    `${label}: ${changed}/${foreground} terrain pixels changed`,
  );
};

const assertTransparentWeather = (clear: Uint8Array, snow: Uint8Array): void => {
  let transparentPixels = 0;
  for (let i = 3; i < clear.length; i += 4) {
    assert.equal(clear[i], snow[i], 'weather must preserve the foreground alpha mask');
    if (clear[i] === 0) transparentPixels++;
  }
  assert.ok(transparentPixels > 100, 'sky remains transparent');
  assertForegroundDifference(clear, snow, clear, 'clear vs snowstorm on a dry terrain');
};

const runTests = async (): Promise<void> => {
  testLookResolution();
  testWeatherValidation();

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-weather-'));
  try {
    const worldPath = path.join(temp, 'assets/worlds/weather_probe.ashfox');
    fs.mkdirSync(path.dirname(worldPath), { recursive: true });
    fs.writeFileSync(worldPath, WEATHER_WORLD, 'utf8');

    rejectView(worldPath, 'top_rain', /does not support weather, wetness, rain, or reflections/);
    rejectView(worldPath, 'wet_ssr', /does not support reflections = "ssr"/);
    rejectView(worldPath, 'dry_puddle', /requires positive wetness/);

    const [clear, snow] = await Promise.all([
      capture(worldPath, 'clear_transparent'),
      capture(worldPath, 'snow_transparent'),
    ]);
    assertTransparentWeather(clear, snow);
    const [wet, off] = await Promise.all([
      capture(worldPath, 'wet_view'),
      capture(worldPath, 'wet_off'),
    ]);
    const dry = await capture(worldPath, 'dry_view');
    assertForegroundDifference(dry, wet, clear, 'dry vs wet');
    assertForegroundDifference(off, wet, clear, 'reflections only: off vs puddle_env');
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
