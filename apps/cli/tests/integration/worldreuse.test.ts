import assert from 'node:assert/strict';
import { bundleWorldHarness, withObserverBundle } from './support/observer';

// The GPU checks of the capture harness that need no world.
const main = async (): Promise<void> =>
  withObserverBundle(await bundleWorldHarness(), async (browser) => {
    const check = async (name: string) => browser.evaluate(`WorldTextureTest.${name}()`);
    // Terrain weather, window borders and convex highlights are masked.
    assert.equal(await check('verifyTerrainPixels'), true);
    // Opaque sky pixels show directly and on all four post tiers, with opaque canvas alpha.
    assert.equal(await check('verifySkyPixels'), 5);
    assert.deepEqual(await check('countNonOpaqueWorldPixels'), [0, 0, 0, 0]);
    // Transparent rain in fog covers what the SDK covers.
    const rain = (await check('verifyFoggedRainCoverage')) as {
      readonly foregroundPixels: number;
      readonly fogShiftMax: number;
      readonly maxChannelDelta: number;
    };
    assert.ok(rain.foregroundPixels > 50 && rain.fogShiftMax >= 15, JSON.stringify(rain));
    assert.ok(rain.maxChannelDelta <= 1, JSON.stringify(rain));
    const water = (await check('verifyNearbyWaterElevationParity')) as {
      readonly maxChannelDelta: number;
    };
    assert.equal(water.maxChannelDelta, 0, 'nearby water elevations reflect alike');
    // Hidden materials stay hidden and a throwing post pass restores its state.
    assert.equal(await check('verifyPostState'), true);
  });

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
