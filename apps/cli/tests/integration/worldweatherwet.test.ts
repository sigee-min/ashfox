import { assertForegroundDifference, captureViews, withWeatherWorld } from './support/worldweather';

const runTests = (): Promise<void> =>
  withWeatherWorld(async (worldPath) => {
    // Both comparisons reuse the wet frame and the clear frame's opaque-terrain mask.
    const [clear, wet, off, dry] = await captureViews(worldPath, [
      'clear_transparent',
      'wet_view',
      'wet_off',
      'dry_view',
    ]);
    assertForegroundDifference(dry, wet, clear, 'dry vs wet');
    assertForegroundDifference(off, wet, clear, 'reflections only: off vs puddle_env');
  });

runTests()
  .then(() => {
    console.log('world weather wetness and reflections capture test ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
