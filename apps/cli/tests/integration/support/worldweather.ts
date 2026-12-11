import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { renderShot, startWorldCapture } from './worldcapture';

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
    chunk_quads = 8;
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

export const withWeatherWorld = async (
  run: (worldPath: string) => Promise<void> | void,
): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-weather-'));
  try {
    const worldPath = path.join(temp, 'assets/worlds/weather_probe.ashfox');
    fs.mkdirSync(path.dirname(worldPath), { recursive: true });
    fs.writeFileSync(worldPath, WEATHER_WORLD, 'utf8');
    await run(worldPath);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

export const captureViews = async (
  worldPath: string,
  views: readonly [string, string, ...string[]],
): Promise<Uint8Array[]> => {
  const capture = await startWorldCapture(worldPath, views);
  try {
    const frames: Uint8Array[] = [];
    for (const view of views) {
      const png = await renderShot(capture.browser, capture.shot(view), capture.assets, false);
      const image = decodePngBytesRgba(png);
      assert.ok(image, `${view} renders a decodable PNG`);
      assert.deepEqual([image.width, image.height], [160, 100]);
      frames.push(image.rgba);
    }
    return frames;
  } finally {
    await capture.close();
  }
};

export const assertForegroundDifference = (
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
