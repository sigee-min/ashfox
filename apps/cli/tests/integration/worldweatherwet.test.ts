import { assertForegroundDifference, captureViews, withWeatherWorld } from './support/worldweather';

const runTests = (): Promise<void> =>
  withWeatherWorld(async (worldPath) => {
    const [dry, wet] = await captureViews(worldPath, ['clear_transparent', 'wet_view']);
    assertForegroundDifference(dry, wet, dry, 'dry vs wet');
  });

runTests()
  .then(() => {
    console.log('world weather wetness capture test ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
