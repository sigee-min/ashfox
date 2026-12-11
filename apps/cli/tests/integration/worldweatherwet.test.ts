import { assertForegroundDifference, capture, withWeatherWorld } from './support/worldweather';

const runTests = (): Promise<void> =>
  withWeatherWorld(async (worldPath) => {
    // Each unit owns its capture lifecycle; the clear frame supplies the same opaque-terrain mask.
    const clear = await capture(worldPath, 'clear_transparent');
    const [wet, off] = await Promise.all([
      capture(worldPath, 'wet_view'),
      capture(worldPath, 'wet_off'),
    ]);
    const dry = await capture(worldPath, 'dry_view');
    assertForegroundDifference(dry, wet, clear, 'dry vs wet');
    assertForegroundDifference(off, wet, clear, 'reflections only: off vs puddle_env');
  });

runTests()
  .then(() => {
    console.log('world weather wetness and reflections cli test ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
