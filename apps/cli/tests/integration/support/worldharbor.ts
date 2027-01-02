import assert from 'node:assert/strict';
import { readSpatial } from '../../../../../packages/library/sdk/spec/spatial';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { resolveWorldObservationLook } from '@ashfox/render-core/observation/contract';
import { prepareObservation, sealObservation } from '../../../src/observe/prepare';
import { startWorldAssetServer } from '../../../src/observe/worldAssets';
import { resolveWorldViewCamera, worldIntent } from '../../../src/observe/worldView';
import { assertPng } from './observecheck';
import { withWorldHarness } from './observer';

const SHOWCASE = path.resolve(__dirname, '../../../../../docs/showcase');
const DOCK = 'at = (18m, 10m, 80m); target = (-6m, 5m, 36m); stage =';
const STALL = 'at = (28.5m, 7.4m, 13.5m); target = (25.5m, 7m, 13.5m); stage =';
const RAIN = 'weather = rain; rain = 0.8; wetness =';
const SHOTS = {
  noon: `${DOCK} noon; weather = clear;`,
  golden: `${DOCK} golden_hour; weather = clear;`,
  night: `${DOCK} night; weather = clear;`,
  rain: `${DOCK} noon; ${RAIN} 1;`,
  stall: `${STALL} noon; ${RAIN} 0;`,
  stallWet: `${STALL} noon; ${RAIN} 1;`,
  walker: 'at = (-95.08m, 10.2m, 41.76m); target = (-93.63m, 5.8m, 38.36m); stage = golden_hour;',
};

/** A crop is left, right, top, bottom in fractions of the picture; `delta` compares `other`. */
const grade = (png: Buffer, [left, right, top, bottom] = [0.1, 0.9, 0.6, 1], other = png) => {
  const { width, height, rgba } = decodePngBytesRgba(png)!;
  const b = decodePngBytesRgba(other)!.rgba;
  const at: number[] = [];
  for (let y = Math.floor(height * top); y < height * bottom; y++)
    for (let x = Math.floor(width * left); x < width * right; x++) at.push((y * width + x) * 4);
  const c = (i: number) => rgba[i]!;
  const mean = (of: (i: number) => number) => at.reduce((sum, i) => sum + of(i), 0) / at.length;
  const luma = (i: number) => 0.2126 * c(i) + 0.7152 * c(i + 1) + 0.0722 * c(i + 2);
  const lumas = at.map(luma).sort((x, y) => x - y);
  const q = (share: number) => lumas[Math.ceil(share * at.length) - 1]!;
  return {
    ...{ mean: mean(luma), median: q(0.5), p95: q(0.95), p99: q(0.99) },
    cyan: mean((i) => Math.max(0, Math.min(c(i + 1), c(i + 2)) - c(i))),
    warmth: mean((i) => c(i) - c(i + 2)),
    detail: mean((i) => Math.abs(c(i + 1) - c(i + 5))),
    delta: mean((i) => [0, 1, 2].reduce((v, k) => v + Math.abs(c(i + k) - b[i + k]!), 0) / 3),
    lit: mean((i) => Number(c(i) > 120 && c(i) - c(i + 2) > 30)),
  };
};

/** One session of the public harbor. Owed after the lantern repair: lamps on wet ground. */
export const testWorldHarbor = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-harbor-'));
  process.once('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
  fs.cpSync(SHOWCASE, temp, { recursive: true, filter: (from) => !/dist$|cache$/.test(from) });
  const file = path.join(temp, 'assets/worlds/fantasy_harbor.ashfox');
  const previews = Object.entries(SHOTS).map(
    ([name, look]) => `preview ${name} { camera = perspective; quality = mobile; ${look} }\n`,
  );
  const source = fs.readFileSync(file, 'utf8').replace(/\}\s*$/, `${previews.join('')}}\n`);
  fs.writeFileSync(file, source);
  const names = Object.keys(SHOTS) as [string, ...string[]];
  const prepared = await prepareObservation(sealObservation({ file }), { previewViews: names });
  const { files, facts, selections } = prepared.worldView!;
  const scene = files.get(`generations/${facts.generation}/scene.json`)!;
  const { timeStages } = JSON.parse(new TextDecoder().decode(scene)).worldState;
  const elevation = (name: string) =>
    timeStages.find(({ stage }: { stage: string }) => stage === name).sunElevationDeg;
  assert.ok(elevation('noon') > elevation('golden_hour'), 'Harbor noon sun above golden hour');
  const pier = [...files]
    .filter(([name]) => name.endsWith('_spatial.json'))
    .map(([, bytes]) => readSpatial(bytes))
    .find(({ ports }) => ports.some((p) => 'pool' in p && p.pool === 'harbor:pier'));
  assert.ok(pier);
  const [x, y, z] = pier.ports[0]!.position;
  for (const [i, rise] of [0, 0, 0, 0, 0, 0, 0, 0, 0.25, 0.5, 0.75, 1, 1].entries()) {
    const at = (z + 0.5 + i / 4 + 0.125) * 16;
    const floor = (y + rise) * 16;
    const lane = pier.boxes.filter(
      ([layer, , l, , a, r, , b]) =>
        layer === 'structure' && l <= x * 16 && x * 16 < r && a <= at && at < b,
    );
    assert.ok(
      lane.some((box) => box[6] === floor) &&
        lane.every((box) => box[6] <= floor || box[3] >= floor + 32),
      'pier exit',
    );
  }
  await withWorldHarness(async (browser) => {
    const server = await browser.worldAssets(files, () => startWorldAssetServer(files));
    const shoot = async (name: keyof typeof SHOTS, withoutLife = false) => {
      const view = selections.get(name)!.view;
      const look = resolveWorldObservationLook(view);
      const { resolvedLook } = worldIntent(view);
      const camera = resolveWorldViewCamera(facts.extent, view);
      const payload = { ...server, ...camera, stage: view.stage, resolvedLook, look };
      const call = `renderWorldObservation(${JSON.stringify(payload)}, 320, 200, ${withoutLife})`;
      const { data } = (await browser.evaluate(`WorldTextureTest.${call}`)) as { data: string };
      const png = Buffer.from(data, 'base64');
      assertPng(png, 320, 200);
      return png;
    };
    const day = grade(await shoot('noon'));
    const dusk = grade(await shoot('golden'));
    const dark = grade(await shoot('night'), [0, 0.99, 0, 1]);
    for (const sea of [day, grade(await shoot('rain'))])
      assert.ok(sea.cyan < 52 && sea.detail > 0.3 && sea.p95 > sea.median + 15, 'water');
    assert.ok(dusk.warmth > day.warmth + 1, 'golden hour');
    assert.ok(dark.mean < day.mean * 0.8 && dark.lit > 0.001, 'night with lit windows');
    const [stall, stallWet] = [await shoot('stall'), await shoot('stallWet')];
    const room = grade(stallWet, [0.63, 0.88, 0.68, 0.96], stall);
    assert.ok(room.detail > 0.1 && room.p95 > room.median && room.delta < 1, 'dry indoors');
    const open = (png: Buffer) => grade(png, [0, 0.15, 0.55, 0.95]).median;
    assert.ok(open(stallWet) < open(stall), 'wet ground');
    const cast = async (bare: boolean) =>
      grade(await shoot('walker', bare), [0.04, 0.24, 0.38, 0.55]).mean;
    assert.ok((await cast(false)) < (await cast(true)) - 8, 'shadow');
  });
};
