import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import type { ChromeRenderer } from '../../src/observe/chrome';
import { startWorldCapture } from './support/worldcapture';
import type { verifyWaterScopeTextureDisposal } from './support/worldharness';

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
    position = (32, 18, 44);
    target = (0, 6, 0);
    width = 96;
    height = 64;
  }
  preview water_transparent {
    camera = perspective;
    position = (-28, 16, 40);
    target = (4, 6, -4);
    camera { fov = 52; }
    width = 96;
    height = 64;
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
  const result = (await browser.evaluate('WorldTextureTest.verifyFoggedRainTransparentSrgb()')) as {
    readonly foregroundPixels: number;
    readonly fogShiftMax: number;
    readonly maxChannelDelta: number;
  };
  assert.ok(result.foregroundPixels > 50, 'fogged rain reference has visible foreground pixels');
  assert.ok(result.fogShiftMax >= 15, `expected active fog color shift, got ${result.fogShiftMax}`);
  assert.ok(
    result.maxChannelDelta <= 1,
    `ObservationOutput fogged transparent rain diverged from native sRGB by ${result.maxChannelDelta}`,
  );
};

const checkWaterElevation = async (browser: ChromeRenderer): Promise<void> => {
  const result = (await browser.evaluate(
    'WorldTextureTest.verifyNearbyWaterElevationParity()',
  )) as {
    readonly waterYA: number;
    readonly waterYBReused: number;
    readonly waterYBFresh: number;
    readonly maxChannelDelta: number;
  };
  assert.ok(
    Math.abs(result.waterYA - 0) < 1e-4,
    `expected first water plane at 0.0, got ${result.waterYA}`,
  );
  assert.ok(
    Math.abs(result.waterYBFresh - 0.1) < 1e-4,
    `expected second water plane at 0.1, got ${result.waterYBFresh}`,
  );
  assert.ok(
    Math.abs(result.waterYBReused - result.waterYBFresh) < 1e-5,
    `invalidateReflection retained stale lastWaterY: reused=${result.waterYBReused}, fresh=${result.waterYBFresh}`,
  );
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
  const decoded = decodePngBytesRgba(manyBytes);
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

  it('matches native sRGB for transparent rain with fog', () => checkFoggedRain(capture!.browser));
  it('invalidates reflections between nearby water elevations', () =>
    checkWaterElevation(capture!.browser));
  it('preserves PNG parity and disposes ripple textures on scope change', () =>
    checkWaterScope(capture!));
});
