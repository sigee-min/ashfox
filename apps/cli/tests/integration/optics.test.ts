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
const fixture = (world: Scene) => {
  if (world === 'district' || world === 'transit') {
    return streetFile(world, 32);
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-water-'));
  process.once('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
  const file = path.join(temp, world + '.ashfox');
  const shot = (name: string, stage: string) =>
    `preview ${name} { camera = perspective; stage = ${stage}; at = (${coast ? 25 : 19}, 11, 4); target = (12, 5, 1); size = (640, 400); }`;
  const coast = world === 'coast';
  fs.writeFileSync(
    file,
    `ashfox 1
world ${world} {
 terrain { size = 64u; chunk_size = 32u; seed = ${coast ? 13 : 21}; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }
 ${coast ? shot('harbor_day', 'noon') + shot('harbor_dusk', 'golden_hour') + shot('harbor_night', 'night') : shot('alpine_lake_shore', 'noon')}
 region delta { landform = island; at = (0, 0); radius = 20; elevation = 12; climate = ${coast ? 'temperate' : 'tundra'}; }
}`,
  );
  return file;
};

type Capture = Awaited<ReturnType<typeof startWorldCapture>>;
type Image = NonNullable<ReturnType<typeof decodePngBytesRgba>>;

// Keep moving residents and traffic out of the optical comparisons. The window
// mask needs native coordinates. All other samples use normalized crops.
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
    const { maxChunkGlbBytes } = checkWorldChunkByteBudget(bundle);
    verifyChunkBytes(maxChunkGlbBytes);
    await browser.evaluate(monitor);
    const started = performance.now();
    const buffers: Buffer[] = [];
    const views = plan(capture.shot).map(opticsShot);
    for (const shot of views) {
      if (expectedQuality) assert.equal(shot.look.quality, expectedQuality);
      buffers.push(await renderShot(browser, shot, assets, false));
      assert.deepEqual(await browser.evaluate('window.checkGraphics()'), []);
    }
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 60000, world + ' render took ' + elapsed + 'ms');
    const labels = views.map((view, i) =>
      view.withoutRain ? names[i - 1] + '_without_streaks' : names[i]!,
    );
    saveWorldCaptureArtifacts(world, labels, buffers);
    return buffers.map((buffer, i) => {
      const image = decodePngBytesRgba(buffer);
      assert.ok(image);
      assert.equal(image.width, views[i]!.width);
      assert.equal(image.height, views[i]!.height);
      return image;
    });
  } finally {
    await capture.close();
  }
};

const percentile = (bins: Uint32Array, count: number, q: number) => {
  let total = 0;
  for (let i = 0; i < bins.length; i++) {
    total += bins[i]!;
    if (total >= Math.ceil(q * count)) return i;
  }
  throw new Error('empty histogram');
};

// Normalized foreground bounds keep headlights, façades and sky out of the road samples.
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

// Measure cyan excess and submerged step contrast on both shores.
const verifyWater = (day: Grade, cyanLimit: number) => {
  assert.ok(day.cyan < cyanLimit, 'excess cyan');
  assert.ok(day.detail > 1.5 && day.p95 > day.median + 15, 'lost submerged detail');
};

const verifyTime = (day: Grade, dusk: Grade, night: Grade) => {
  assert.ok(dusk.warmth > day.warmth + 1, 'expected warmer dusk');
  assert.ok(night.mean < day.mean * 0.8, 'expected darker night');
};

const verifyStreet = (dry: Grade, wet: Grade) => {
  assert.ok(wet.median < dry.median, 'street must darken');
  assert.ok(wet.p99 >= dry.p99 + 3, 'expected reflection gain');
};

const verifyRoom = (dry: Grade, wet: Grade) => {
  assert.ok(dry.detail > 0.1 && dry.p95 > dry.median, 'empty room image');
  assert.ok(wet.delta < 2, 'rain leaked indoors');
};

const harbor = async () => {
  const names = ['harbor_day', 'harbor_dusk', 'harbor_night'] as const;
  const images = await frames('coast', names, (shot) => {
    const views = names.map(shot);
    assert.deepEqual(
      views.map((view) => view.stage),
      ['noon', 'golden_hour', 'night'],
    );
    for (const view of views) assert.deepEqual({ ...view, stage: 'noon' }, views[0]);
    return views;
  });
  const grades = images.map((image) => measure(image));
  console.log(names, grades);
  verifyWater(grades[0]!, 52);
  verifyTime(grades[0]!, grades[1]!, grades[2]!);
};

const alpine = async () => {
  const name = 'alpine_lake_shore';
  const [image] = await frames('alpine', [name], (shot) => {
    const view = shot(name);
    assert.equal(view.stage, 'noon');
    return [view];
  });
  const grade = measure(image!);
  console.log(name, grade);
  verifyWater(grade, 74);
};

const avenue = async () => {
  const names = ['day_avenue_rain', 'day_avenue'] as const;
  const [image] = await frames('transit', names, (shot) => {
    const rain = shot(names[0]);
    const day = shot(names[1]);
    assert.equal(day.stage, 'noon');
    assert.deepEqual({ ...rain, look: day.look }, day);
    assert.deepEqual(rain.look, {
      weather: 'rain',
      quality: 'balanced',
      wetness: 0.85,
      rain: 0.6,
    });
    return [rain];
  });
  assert.ok(measure(image!).detail > 0.1);
};

// The lodge has a rear window and a foreshortened side window. Exclude
// five pixels around their frames from both precipitation samples.
const throughWindow = (x: number, y: number, inset: number) =>
  (x >= 240 + inset && x < 400 - inset && y >= 105 + inset && y < 210 - inset) ||
  (x >= 524 + inset && y >= 77 - (x - 524) * 0.56 + inset && y < 214 + (x - 524) * 0.06 - inset);

const verifyParticles = (wet: Image, hidden: Image) => {
  assert.equal(wet.width, 640);
  assert.equal(wet.height, 400);
  let sheltered = 0,
    exposed = 0;
  for (let y = 0; y < wet.height; y++) {
    for (let x = 0; x < wet.width; x++) {
      const i = (y * wet.width + x) * 4;
      // A reused render target can round a single color channel by one code.
      // Ignore only that quantization step in the particle difference.
      const signal =
        Math.abs(wet.rgba[i]! - hidden.rgba[i]!) +
        Math.abs(wet.rgba[i + 1]! - hidden.rgba[i + 1]!) +
        Math.abs(wet.rgba[i + 2]! - hidden.rgba[i + 2]!);
      if (signal <= 1) continue;
      if (throughWindow(x, y, 5)) exposed++;
      else if (!throughWindow(x, y, -5)) sheltered++;
    }
  }
  console.log({ sheltered, exposed });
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
    const dry = measure(first!, undefined, crop),
      wet = measure(second!, first!, crop);
    console.log(names, { dry, wet });
    verify(dry, wet);
  };

const shelter = async () => {
  const name = 'lodge_rain';
  const [wet, hidden] = await frames('district', [name], (shot) => {
    // Compare depth-tested streaks before the post stack spreads window light
    // onto adjacent indoor pixels. Both frames retain the same wet materials.
    const view = { ...shot(name), transparent: true };
    return [view, { ...view, withoutRain: true }];
  });
  assert.ok(wet && hidden);
  verifyParticles(wet, hidden);
};

const verifyGpuWeatherOcclusion = () => {
  const partition = { size: 16, chunkSize: 8 };
  const chunks = new Map([
    ['0_1', { cx: 0, cz: 1, boxColliders: [] as const }],
    [
      '1_1',
      {
        cx: 1,
        cz: 1,
        boxColliders: [{ kind: 'structure', min: [0, 2, 1], max: [2, 3, 3] }] as const,
      },
    ],
  ]);
  const queryHeight = (wx: number, wz: number) => {
    const [cx, cz] = wetShelterChunkAt(partition, wx, wz);
    return queryChunkOccluderTop(chunks.get(`${cx}_${cz}`), partition, wx, wz);
  };
  const root = new Group();
  const wetness = new WetnessController(DEFAULT_WETNESS_STATE, WETNESS_DYNAMICS);
  wetness.setWetness({ rainIntensity: 0.8, surfaceWetness: 0.8, puddleCoverage: 0.5 });
  const weather = createWorldWeatherController(root, {
    quality: 'high',
    wetness,
    heightRange: [0, 10],
    queryColumnHeight: queryHeight,
  });
  const camera = new PerspectiveCamera(72, 1.6);
  camera.position.set(1, 2.5, 2);
  camera.lookAt(5, 2.5, 2);
  camera.updateMatrixWorld(true);
  try {
    weather.update(1, 'noon', { x: 4, z: 2 }, camera, undefined, 'rain');
    assert.ok(weather.getStats().visibleParticles > 0);
    assert.equal(weather.isOccludedAt(1, 2.5, 2), true, 'point under roof collider is occluded');
    assert.equal(weather.isOccludedAt(1, 4.5, 2), false, 'point above roof collider is open');
    assert.equal(weather.isOccludedAt(-2, 2.5, 2), false, 'open neighboring chunk is not occluded');
  } finally {
    weather.dispose();
  }
};

const particleBoundaries = () => {
  verifyGpuWeatherOcclusion();

  const blank = { width: 640, height: 400, rgba: new Uint8Array(640 * 400 * 4) };
  const wet = { ...blank, rgba: blank.rgba.slice() };
  assert.throws(() => verifyParticles(wet, blank), /missing exterior/);
  wet.rgba[(150 * 640 + 300) * 4] = 2;
  verifyParticles(wet, blank);
  wet.rgba[(43 * 640 + 285) * 4 + 2] = 2;
  assert.throws(() => verifyParticles(wet, blank), /inside shelter/);
};

const boundaries = async () => {
  verifyChunkBytes(1_536_000);
  assert.throws(() => verifyChunkBytes(1_536_001), /1536 KB/);
  particleBoundaries();
  const source = `ashfox 1
world quartz_delta {
  terrain { size = 64u; chunk_size = 32u; chunk_quads = 4; seed = 13; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }
  preview unfamiliar_gully { camera = perspective; stage = noon; at = (20, 18, 30); target = (0, 6, 0); size = (96, 64); quality = balanced; weather = rain; wetness = 1; rain = 0.8; }
  region delta { landform = island; at = (0, 0); radius = 14; elevation = 10; climate = temperate; }
}`;
  const prepared = prepareWorldSnapshot(sealObservation({ source, name: 'quartz_delta.ashfox' }));
  assert.deepEqual(declaredWorldShot(prepared, 'unfamiliar_gully').look, {
    quality: 'balanced',
    weather: 'rain',
    rain: 0.8,
    wetness: 1,
  });
  assert.throws(() => declaredWorldShot(prepared, 'missing'));
  const sample = (offset: number, peak: number) => {
    const rgba = new Uint8Array(100 * 50 * 4);
    for (let i = 0; i < 5000; i++) {
      const v = i % 10 === 5 ? peak : offset + (i % 2) * 8;
      rgba.set([v, v, v, 255], i * 4);
    }
    return { width: 100, height: 50, rgba };
  };
  const original = sample(50, 90),
    dry = measure(original);
  assert.equal(measure(original, original, [0, 1, 0]).delta, 0);
  verifyRoom(dry, measure(sample(51, 91), original));
  assert.throws(() => verifyRoom(dry, measure(sample(52, 92), original)), /leaked/);
  verifyStreet(dry, measure(sample(30, 110)));
  assert.throws(() => verifyStreet(dry, measure(sample(30, 90))), /gain/);
  assert.throws(() => verifyStreet(dry, measure(sample(50, 110))), /darken/);
  verifyWater(dry, 52);
  assert.throws(() => verifyWater({ ...dry, cyan: 52 }, 52), /cyan/);
  assert.throws(() => verifyWater({ ...dry, detail: 0 }, 52), /detail/);
  const dusk = { ...dry, warmth: 10 },
    night = measure(sample(10, 50));
  verifyTime(dry, dusk, night);
  assert.throws(() => verifyTime(dry, dry, night), /warmer/);
  assert.throws(() => verifyTime(dry, dusk, dry), /darker/);
};

const optics = {
  harbor,
  alpine,
  avenue,
  neon: pair('transit', ['asphalt', 'asphalt_rain'], 0.9, 0.7, [0.45, 0.85, 0.68], verifyStreet),
  plaza: pair('district', ['paving', 'paving_rain'], 0.9, 0.7, foreground, verifyStreet),
  shelter,
  tavern: pair('district', ['lodge', 'lodge_rain'], 1, 0.8, [0, 1, 0], verifyRoom),
  metrics: boundaries,
};
const files = require('./captureGroups.json') as Readonly<Record<string, string>>;
const groups = Object.keys(files).filter((key) => files[key] === path.basename(__filename));
const checks = new Map(Object.entries(optics).map(([name, check]) => ['optics-' + name, check]));

async function main() {
  assert.deepEqual(groups.sort(), [...checks.keys()].sort(), 'captureGroups.json');
  const selected = process.env.ASHFOX_CAPTURE_GROUP;
  for (const group of selected ? [selected] : groups) {
    const check = checks.get(group);
    assert.ok(check, group);
    await check();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
