import { assertWorldPng } from './support/worldframe';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import type { ChromeRenderer } from '../../src/observe/chrome';
import { startPreparedWorldAssetServer } from '../../src/observe/worldAssets';
import { startWorldCapture } from './support/worldcapture';
import type { verifyWaterScopeTextureDisposal } from '../../../../packages/render-core/tests/integration/support/worldharness';

const WATER_WORLD = `ashfox 1
world multiview_water_probe {
  terrain {
    size = 64u;
    chunk_size = 32u;
    chunk_quads = 4;
    seed = 11;
    edge = ocean;
    sea_level = 6;
    hydrology { rivers = 0; lakes = false; }
  }
  preview water_opaque {
    camera = perspective;
    at = (32, 18, 44);
    target = (0, 6, 0);
    size = (96, 64);
  }
  preview water_transparent {
    camera = perspective;
    at = (-28, 16, 40);
    target = (4, 6, -4);
    camera { fov = 52; }
    size = (96, 64);
    background = transparent;
  }
  region island {
    landform = island;
    at = (0, 0);
    radius = 14;
    elevation = 10;
    climate = temperate;
  }
}
`;

const VIEWS = ['water_opaque', 'water_transparent'] as const;

const checkFoggedRain = async (browser: ChromeRenderer): Promise<void> => {
  const result = (await browser.evaluate('WorldTextureTest.verifyFoggedRainCoverage()')) as {
    readonly foregroundPixels: number;
    readonly fogShiftMax: number;
    readonly maxChannelDelta: number;
  };
  assert.ok(result.foregroundPixels > 50, 'fogged rain reference has visible foreground pixels');
  assert.ok(result.fogShiftMax >= 15, `expected active fog color shift, got ${result.fogShiftMax}`);
  assert.ok(
    result.maxChannelDelta <= 1,
    `LookPostOutput fogged transparent rain diverged from SDK coverage output by ${result.maxChannelDelta}`,
  );
};

const checkWaterElevation = async (browser: ChromeRenderer): Promise<void> => {
  const result = (await browser.evaluate(
    'WorldTextureTest.verifyNearbyWaterElevationParity()',
  )) as {
    readonly maxChannelDelta: number;
  };
  assert.equal(
    result.maxChannelDelta,
    0,
    `nearby water elevation reflection diverged by ${result.maxChannelDelta}`,
  );
};

type Capture = Awaited<ReturnType<typeof startWorldCapture>>;
type WaterResult = Awaited<ReturnType<typeof verifyWaterScopeTextureDisposal>>;

const checkWaterPngParity = ({ opaquePng, reusedPng, freshPng }: WaterResult): void => {
  assert.ok(decodePngBytesRgba(Buffer.from(opaquePng, 'base64')), 'water_opaque renders a PNG');
  const manyBytes = Buffer.from(reusedPng, 'base64');
  const singleBytes = Buffer.from(freshPng, 'base64');
  const decoded = assertWorldPng(manyBytes, 96, 64, 'water_transparent');
  assert.ok(decoded, 'water_transparent renders a decodable PNG');
  assert.ok(
    decoded.rgba.some((_, i) => i % 4 === 3 && decoded.rgba[i]! < 255),
    'water_transparent keeps transparent sky pixels',
  );
  assert.ok(
    decoded.rgba.some((_, i) => i % 4 === 3 && decoded.rgba[i]! > 0),
    'water_transparent keeps visible foreground water/terrain pixels',
  );
  assert.equal(
    Buffer.compare(manyBytes, singleBytes),
    0,
    'opaque-to-transparent water PNG parity with changed camera',
  );
};

const checkWaterScope = async ({ assets, browser, shot }: Capture): Promise<void> => {
  const { width, height, ...opaque } = shot(VIEWS[0]);
  const transparent = shot(VIEWS[1]);
  const args = [{ ...opaque, ...assets }, { ...transparent, ...assets }, width, height];
  const result = (await browser.evaluate(
    `WorldTextureTest.verifyWaterScopeTextureDisposal(${args.map((arg) => JSON.stringify(arg)).join(', ')})`,
  )) as WaterResult;
  assert.equal(result.hasRipple, true, 'water world must borrow an exported ripple normalMap');
  assert.equal(
    result.disposedDuringReuse,
    0,
    'ordinary multi-view capture must not dispose the borrowed ripple texture',
  );
  assert.equal(
    result.disposedAfterScopeChange,
    1,
    'replacing a water-containing scope must dispose the borrowed ripple texture',
  );
  checkWaterPngParity(result);
};

describe('world render reuse', () => {
  let root: string | undefined;
  let capture: Capture | undefined;
  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-worldreuse-'));
    const world = path.join(root, 'multiview_water_probe.ashfox');
    fs.writeFileSync(world, WATER_WORLD);
    capture = await startWorldCapture(world, VIEWS);
  });
  after(async () => {
    try {
      await capture?.close();
    } finally {
      if (root) fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('masks terrain weather, window borders and convex highlights on the GPU', async () => {
    assert.equal(await capture!.browser.evaluate('WorldTextureTest.verifyTerrainPixels()'), true);
  });

  it('renders opaque sky pixels directly and on all four post tiers', async () => {
    assert.equal(await capture!.browser.evaluate('WorldTextureTest.verifySkyPixels()'), 5);
  });

  it('writes opaque canvas alpha on every world post tier', async () => {
    const counts = await capture!.browser.evaluate('WorldTextureTest.countNonOpaqueWorldPixels()');
    assert.deepEqual(counts, [0, 0, 0, 0]);
  });

  it('matches SDK coverage output for transparent rain with fog', () =>
    checkFoggedRain(capture!.browser));
  it('preserves frame parity between nearby water elevations', () =>
    checkWaterElevation(capture!.browser));
  it('preserves PNG parity and disposes ripple textures on scope change', () =>
    checkWaterScope(capture!));
  it('keeps hidden materials hidden and restores post-pass state on throw', async () => {
    assert.equal(await capture!.browser.evaluate('WorldTextureTest.verifyPostState()'), true);
  });

  it('serves validated GI sidecars and rejects partial or mismatched pairs', async () => {
    const { assets, bundle } = capture!;
    const gi0 = bundle.chunks.find((c) => c.giBinPath && c.giBinBytes)!;
    const res = await fetch(new URL(gi0.giBinPath!, assets.manifestUrl));
    assert.equal(res.status, 200);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), gi0.giBinBytes);
    const { giBinPath: _p, giBinBytes: _b, ...noGiChunk } = gi0;
    const noGiSrv = await startPreparedWorldAssetServer(
      { ...bundle, chunks: [noGiChunk, ...bundle.chunks.filter((c) => c !== gi0)] },
      new Map(),
      [],
    );
    try {
      assert.equal((await fetch(new URL(gi0.giBinPath!, noGiSrv.manifestUrl))).status, 404);
    } finally {
      await noGiSrv.close();
    }
    for (const bad of [
      { giBinBytes: undefined },
      { giBinPath: undefined },
      { giBinPath: '../bad.gi.bin' },
    ]) {
      await assert.rejects(() =>
        startPreparedWorldAssetServer({ ...bundle, chunks: [{ ...gi0, ...bad }] }, new Map(), []),
      );
    }
  });
});
