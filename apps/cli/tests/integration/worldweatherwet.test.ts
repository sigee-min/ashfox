import { assertForegroundDifference, captureViews, withWeatherWorld } from './support/worldweather';

const runTests = (): Promise<void> =>
  withWeatherWorld(async (worldPath) => {
    // The dry frame also supplies the opaque-terrain mask for both comparisons.
    const [dry, wet, off] = await captureViews(worldPath, [
      'clear_transparent',
      'wet_view',
      'wet_off',
    ]);
    assertForegroundDifference(dry, wet, dry, 'dry vs wet');
    assertForegroundDifference(off, wet, dry, 'reflections only: off vs puddle_env');
  });

runTests()
  .then(() => {
    console.log('world weather wetness and reflections capture test ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
