import assert from 'node:assert/strict';
import { resolveWorldObservationLook } from '@ashfox/render-core/observation/contract';
import type { verifyWaterScopeTextureDisposal } from '../../../../packages/render-core/tests/integration/support/worldharness';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';
import { startWorldAssetServer } from '../../src/observe/worldAssets';
import { resolveWorldViewCamera, worldIntent } from '../../src/observe/worldView';
import { KIT, WORLD } from './support/multiviewworld';
import { withTempDir, writeAssetFixture } from './support/observecheck';
import { assertWorldPng } from './support/worldframe';
import { baseAtmosphere } from '../../../../packages/engine-core/tests/support/worldatmo';
import { bundleWorldHarness, withObserverBundle } from './support/observer';

const main = async (): Promise<void> =>
  withObserverBundle(await bundleWorldHarness(), async (browser) => {
    await withTempDir('ashfox-reuse-', async (dir) => {
      const file = writeAssetFixture(
        dir,
        'worlds',
        'multiview_probe',
        WORLD,
        KIT.replace('sea = 0m', 'sea = 8m'),
      );
      const { worldView } = await prepareObservation(sealObservation({ file }), {
        previewViews: ['east', 'west'],
      });
      const { files, facts, selections } = worldView!;
      const server = await browser.worldAssets(files, () => startWorldAssetServer(files));
      const shot = (name: string) => {
        const { view } = selections.get(name)!;
        return {
          ...server,
          ...resolveWorldViewCamera(facts.extent, view),
          stage: view.stage,
          resolvedLook: worldIntent(view).resolvedLook,
          look: resolveWorldObservationLook(view),
          transparent: name === 'west',
        };
      };
      const args = JSON.stringify([shot('east'), shot('west'), 96, 64]);
      await browser.evaluate(
        `globalThis.water = WorldTextureTest.verifyWaterScopeTextureDisposal(...${args}); void 0`,
      );
      // Each command awaits one real frame, including the cold renderer.
      type Probe = ReturnType<typeof verifyWaterScopeTextureDisposal>;
      const next = () => browser.evaluate('water.next()') as ReturnType<Probe['next']>;
      const png = async () => {
        const frame = await next();
        assert.ok(!frame.done);
        return frame.value;
      };
      const opaque = await png(),
        reused = await png(),
        returned = await png(),
        fresh = await png(),
        replaced = await png();
      const result = await next();
      assert.ok(result.done);
      assert.deepEqual(result.value, {
        hasRipple: false,
        disposedDuringReuse: 0,
        disposedAfterScopeChange: 1,
      });
      assertWorldPng(Buffer.from(opaque, 'base64'), 96, 64, 'east');
      const { rgba } = assertWorldPng(Buffer.from(reused, 'base64'), 96, 64, 'west');
      assert.ok(
        rgba.some((v, i) => i % 4 === 3 && v === 0),
        'transparent sky',
      );
      assert.ok(
        rgba.some((v, i) => i % 4 === 3 && v > 0),
        'visible foreground',
      );
      assert.ok(opaque === returned, 'opaque water PNG after returning from west');
      assert.ok(replaced === fresh, 'replacement scope water PNG parity');
      assert.ok(reused === fresh, 'changed-camera water PNG parity');
    });

    const check = async (name: string, input?: unknown) =>
      browser.evaluate(`WorldTextureTest.${name}(${JSON.stringify(input)})`);
    // Opaque sky pixels show directly and on all four post tiers, with opaque canvas alpha.
    assert.equal(await check('verifySkyPixels', baseAtmosphere()), 5);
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

    // Terrain weather, window borders and convex highlights are masked.
    assert.equal(await check('verifyTerrainPixels'), true);
  });

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
