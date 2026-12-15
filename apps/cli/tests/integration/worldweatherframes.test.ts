import assert from 'node:assert/strict';
import { assertForegroundDifference, captureViews, withWeatherWorld } from './support/worldweather';

const assertTransparentWeather = (clear: Uint8Array, snow: Uint8Array): void => {
  let transparentPixels = 0;
  for (let i = 3; i < clear.length; i += 4) {
    assert.equal(clear[i], snow[i], 'weather must preserve the foreground alpha mask');
    if (clear[i] === 0) transparentPixels++;
  }
  assert.ok(transparentPixels > 100, 'sky remains transparent');
  assertForegroundDifference(clear, snow, clear, 'clear vs snowstorm on a dry terrain');
};

const runTests = (): Promise<void> =>
  withWeatherWorld(async (worldPath) => {
    const [clear, snow, wet] = await captureViews(worldPath, [
      'clear_transparent',
      'snow_transparent',
      'wet_view',
    ]);
    assertForegroundDifference(clear, wet, clear, 'dry vs wet');
    assertTransparentWeather(clear, snow);
  });

runTests()
  .then(() => {
    console.log('world weather alpha capture test ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
