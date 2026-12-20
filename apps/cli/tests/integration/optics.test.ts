import { monitor, verifyChunkBytes } from './support/graphics';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Group, PerspectiveCamera } from 'three';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_DYNAMICS,
  WetnessController,
  queryChunkOccluderTop,
  wetShelterChunkAt,
} from '../../../../packages/library/sdk/spec/wetness';
import { createWorldWeatherController } from '../../../../packages/library/sdk/three/adapters/v185';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { checkWorldChunkByteBudget } from '../../../../packages/engine-core/src/audit/world/chunkPerf';
import { resolveWorldObservationLook } from '@ashfox/render-core/observation/contract';
import { prepareWorldSnapshot } from '@ashfox/asset-build';
import { sealObservation } from '../../src/observe/prepare';
import {
  declaredWorldShot,
  renderShot,
  startWorldCapture,
  type SharedViews,
  type WorldShot,
} from './support/worldcapture';
import { saveWorldCaptureArtifacts, streetFile } from './support/worldgates';

type Scene = Parameters<typeof saveWorldCaptureArtifacts>[0];
const preview = (name: string, stage: string, pos: string, target: string) =>
  `preview ${name} { camera = perspective; stage = ${stage}; at = (${pos}); target = (${target}); size = (640, 400); }`;
const fixture = (world: Scene) => {
  if (world === 'district' || world === 'transit') return streetFile(world, 32);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-water-'));
  process.once('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
  const file = path.join(temp, world + '.ashfox');
  const coast = world === 'coast';
  const pos = `${coast ? 25 : 19}, 11, 4`;
  const views = coast
    ? preview('harbor_day', 'noon', pos, '12, 5, 1') +
      preview('harbor_dusk', 'golden_hour', pos, '12, 5, 1') +
      preview('harbor_night', 'night', pos, '12, 5, 1')
    : preview('alpine_lake_shore', 'noon', pos, '12, 5, 1');
  fs.writeFileSync(
    file,
    `ashfox 1\nworld ${world} {\n terrain { size = 64u; chunk_size = 32u; seed = ${coast ? 13 : 21}; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }\n ${views}\n region delta { landform = island; at = (0, 0); radius = 20; elevation = 12; climate = ${coast ? 'temperate' : 'tundra'}; }\n}`,
  );
  return file;
};

type Capture = Awaited<ReturnType<typeof startWorldCapture>>;
type Image = NonNullable<ReturnType<typeof decodePngBytesRgba>>;

const opticsShot = (view: WorldShot): WorldShot => {
  assert.equal(view.width / view.height, 1.6);
  return { ...view, withoutLife: true, ...(view.transparent ? {} : { width: 160, height: 100 }) };
};

const frames = async (
  world: Scene,
  names: SharedViews,
  plan: (shot: Capture['shot']) => readonly WorldShot[],
  expectedQuality?: WorldShot['look']['quality'],
) => {
  const capture = await startWorldCapture(fixture(world), names);
  try {
    const { browser, bundle, assets } = capture;
    for (const chunk of bundle.chunks)
      verifyChunkBytes(chunk.glbBytes.byteLength, bundle.chunkSize);
    await browser.evaluate(monitor);
    const buffers: Buffer[] = [];
    const views = plan(capture.shot).map(opticsShot);
    for (const shot of views) {
      if (expectedQuality) assert.equal(shot.look.quality, expectedQuality);
      buffers.push(await renderShot(browser, shot, assets, false));
      assert.deepEqual(await browser.evaluate('window.checkGraphics()'), []);
    }
    const labels = views.map((v, i) =>
      v.withoutRain ? names[i - 1] + '_without_streaks' : names[i]!,
    );
    saveWorldCaptureArtifacts(world, labels, buffers);
    return buffers.map((buffer, i) => {
      const image = decodePngBytesRgba(buffer);
      assert.ok(image && image.width === views[i]!.width && image.height === views[i]!.height);
      return image;
    });
  } finally {
    await capture.close();
  }
};

const percentile = (bins: Uint32Array, count: number, q: number) => {
  for (let i = 0, total = 0; i < bins.length; i++) {
    total += bins[i]!;
    if (total >= Math.ceil(q * count)) return i;
  }
  throw new Error('empty histogram');
};

type Crop = readonly [left: number, right: number, top: number];
const foreground: Crop = [0.1, 0.9, 0.6];
const measure = (
  { width, height, rgba }: Image,
  reference?: Image,
  [left, right, top]: Crop = foreground,
) => {
  let count = 0,
    cyan = 0,
    warmth = 0,
    light = 0,
    delta = 0,
    texture = 0;
  const bins = new Uint32Array(256);
  for (let y = Math.floor(height * top); y < height; y++) {
    for (let x = Math.floor(width * left); x < width * right; x++) {
      const i = (y * width + x) * 4;
      const r = rgba[i]!,
        g = rgba[i + 1]!,
        b = rgba[i + 2]!;
      const luma = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
      bins[luma]++;
      light += luma;
      warmth += r - b;
      cyan += Math.max(0, Math.min(g, b) - r);
      if (x + 1 < width) texture += Math.abs(g - rgba[i + 5]!);
      if (reference)
        delta +=
          Math.abs(r - reference.rgba[i]!) +
          Math.abs(g - reference.rgba[i + 1]!) +
          Math.abs(b - reference.rgba[i + 2]!);
      count++;
    }
  }
  return {
    mean: light / count,
    cyan: cyan / count,
    warmth: warmth / count,
    detail: texture / count,
    delta: delta / (3 * count),
    median: percentile(bins, count, 0.5),
    p95: percentile(bins, count, 0.95),
    p99: percentile(bins, count, 0.99),
  };
};
type Grade = ReturnType<typeof measure>;

const verifyWater = (day: Grade, cyanLimit: number) => {
  assert.ok(day.cyan < cyanLimit && day.detail > 1.5 && day.p95 > day.median + 15, 'water grade');
};
const verifyStreet = (dry: Grade, wet: Grade) => {
  assert.ok(wet.median < dry.median && wet.p99 >= dry.p99 + 3, 'wet street grade');
};
const verifyRoom = (dry: Grade, wet: Grade) => {
  assert.ok(dry.detail > 0.1 && dry.p95 > dry.median && wet.delta < 2, 'indoor room grade');
};
const throughWindow = (x: number, y: number, inset: number) =>
  (x >= 240 + inset && x < 400 - inset && y >= 105 + inset && y < 210 - inset) ||
  (x >= 524 + inset && y >= 77 - (x - 524) * 0.56 + inset && y < 214 + (x - 524) * 0.06 - inset);

const verifyParticles = (wet: Image, hidden: Image) => {
  let sheltered = 0,
    exposed = 0;
  for (let y = 0; y < wet.height; y++) {
    for (let x = 0; x < wet.width; x++) {
      const i = (y * wet.width + x) * 4;
      if (
        Math.abs(wet.rgba[i]! - hidden.rgba[i]!) +
          Math.abs(wet.rgba[i + 1]! - hidden.rgba[i + 1]!) +
          Math.abs(wet.rgba[i + 2]! - hidden.rgba[i + 2]!) <=
        1
      )
        continue;
      if (throughWindow(x, y, 5)) exposed++;
      else if (!throughWindow(x, y, -5)) sheltered++;
    }
  }
  assert.equal(sheltered, 0, 'visible precipitation inside shelter');
  assert.ok(exposed > 0, 'missing exterior precipitation through window');
};

const pair =
  (
    world: Scene,
    names: readonly [string, string],
    wetness: number,
    rain: number,
    crop: Crop,
    verify: (dry: Grade, wet: Grade) => void,
  ) =>
  async () => {
    const [first, second] = await frames(
      world,
      names,
      (shot) => {
        const dry = shot(names[0]),
          wet = shot(names[1]);
        assert.equal(dry.stage, 'night');
        assert.deepEqual(dry.look, resolveWorldObservationLook({}));
        assert.deepEqual(wet, {
          ...dry,
          look: { quality: dry.look.quality, weather: 'rain', wetness, rain },
        });
        return [dry, wet];
      },
      'high',
    );
    verify(measure(first!, undefined, crop), measure(second!, first!, crop));
  };

const optics = {
  harbor: async () => {
    const names = ['harbor_day', 'harbor_dusk', 'harbor_night'] as const;
    const grades = (await frames('coast', names, (shot) => names.map(shot))).map((img) =>
      measure(img),
    );
    verifyWater(grades[0]!, 52);
    assert.ok(grades[1]!.warmth > grades[0]!.warmth + 1 && grades[2]!.mean < grades[0]!.mean * 0.8);
  },
  alpine: async () => {
    const [image] = await frames('alpine', ['alpine_lake_shore'], (shot) => [
      shot('alpine_lake_shore'),
    ]);
    verifyWater(measure(image!), 74);
  },
  avenue: async () => {
    const [image] = await frames('transit', ['day_avenue_rain', 'day_avenue'], (shot) => [
      shot('day_avenue_rain'),
    ]);
    assert.ok(measure(image!).detail > 0.1);
  },
  neon: pair('transit', ['asphalt', 'asphalt_rain'], 0.9, 0.7, [0.45, 0.85, 0.68], verifyStreet),
  plaza: pair('district', ['paving', 'paving_rain'], 0.9, 0.7, foreground, verifyStreet),
  shelter: async () => {
    const [wet, hidden] = await frames('district', ['lodge_rain'], (shot) => {
      const view = { ...shot('lodge_rain'), transparent: true };
      return [view, { ...view, withoutRain: true }];
    });
    verifyParticles(wet!, hidden!);
  },
  tavern: pair('district', ['lodge', 'lodge_rain'], 1, 0.8, [0, 1, 0], verifyRoom),
  metrics: async () => {
    for (const [size, expected] of [
      [64, 2_097_152],
      [128, 8_388_608],
    ] as const) {
      assert.equal(
        checkWorldChunkByteBudget({ chunkSize: size, chunks: [] }).chunkLimitBytes,
        expected,
      );
      verifyChunkBytes(expected, size);
      assert.throws(() => verifyChunkBytes(0, size), /empty/);
      assert.throws(() => verifyChunkBytes(expected + 1, size), new RegExp(`${expected} bytes`));
    }
    const partition = { size: 16, chunkSize: 8 };
    const chunks = new Map([
      [
        '1_1',
        {
          cx: 1,
          cz: 1,
          boxColliders: [{ kind: 'structure', min: [0, 2, 1], max: [2, 3, 3] }] as const,
        },
      ],
    ]);
    const wetness = new WetnessController(DEFAULT_WETNESS_STATE, WETNESS_DYNAMICS);
    wetness.setWetness({ rainIntensity: 0.8, surfaceWetness: 0.8, puddleCoverage: 0.5 });
    const weather = createWorldWeatherController(new Group(), {
      quality: 'high',
      wetness,
      heightRange: [0, 10],
      queryColumnHeight: (wx, wz) => {
        const [cx, cz] = wetShelterChunkAt(partition, wx, wz);
        return queryChunkOccluderTop(chunks.get(`${cx}_${cz}`), partition, wx, wz);
      },
    });
    const camera = new PerspectiveCamera(72, 1.6);
    camera.position.set(1, 2.5, 2);
    camera.lookAt(5, 2.5, 2);
    camera.updateMatrixWorld(true);
    try {
      weather.update(1, 'noon', { x: 4, z: 2 }, camera, undefined, 'rain');
      assert.ok(weather.getStats().visibleParticles > 0);
      assert.equal(weather.isOccludedAt(1, 2.5, 2), true);
      assert.equal(weather.isOccludedAt(1, 4.5, 2), false);
    } finally {
      weather.dispose();
    }
    const prepared = prepareWorldSnapshot(
      sealObservation({
        source: `ashfox 1\nworld quartz_delta {\n terrain { size = 64u; chunk_size = 32u; chunk_quads = 4; seed = 13; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }\n preview unfamiliar_gully { camera = perspective; stage = noon; at = (20, 18, 30); target = (0, 6, 0); size = (96, 64); quality = balanced; weather = rain; wetness = 1; rain = 0.8; }\n region delta { landform = island; at = (0, 0); radius = 14; elevation = 10; climate = temperate; }\n}`,
        name: 'quartz_delta.ashfox',
      }),
    );
    assert.deepEqual(declaredWorldShot(prepared, 'unfamiliar_gully').look, {
      quality: 'balanced',
      weather: 'rain',
      rain: 0.8,
      wetness: 1,
    });
    assert.throws(() => declaredWorldShot(prepared, 'missing'));
  },
};

const files = require('./captureGroups.json') as Readonly<Record<string, string>>;
const groups = Object.keys(files).filter((key) => files[key] === path.basename(__filename));
const checks = new Map(Object.entries(optics).map(([name, check]) => ['optics-' + name, check]));

(async () => {
  assert.deepEqual(groups.sort(), [...checks.keys()].sort(), 'captureGroups.json');
  const selected = process.env.ASHFOX_CAPTURE_GROUP;
  for (const group of selected ? [selected] : groups) {
    const check = checks.get(group);
    assert.ok(check, group);
    await check();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
