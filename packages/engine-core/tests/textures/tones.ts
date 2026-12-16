import assert from 'node:assert/strict';
import {
  createPaintGridFactory,
  type TextureRegion,
} from '../../src/compiler/program/asset/texture/raster';
import { rampRole } from '../../src/compiler/program/asset/texture/palette';
import { probeFinishes } from '../audit/namecapture';
import { DEFAULT_CHART_PBR } from '../../src/compiler/program/asset/texture/pbr';
import { applyGrainModes } from '../../src/compiler/program/asset/texture/grain';
import { tonalArea } from '../../src/compiler/program/asset/texture/roleDepth';

const region: TextureRegion = {
  x: 0,
  y: 0,
  width: 64,
  height: 64,
  pointAt: (x, y) => [x, y, 0],
};
const make = createPaintGridFactory(
  new Map([
    ['base', rampRole('#454545', '#808080', '#cccccc')],
    ['twin', rampRole('#454545', '#808080', '#cccccc')],
    ['trim', rampRole('#345678', '#456789', '#abcdef')],
  ]),
);
const pos = { offset: 0, line: 1, column: 1 };
function histogram(seed: number) {
  const grid = make(64, 64);
  grid.values.fill(1);
  grid.tones.fill(2);
  assert.ok(
    applyGrainModes(
      grid,
      [region],
      () => 'clustered',
      seed,
      'spec',
      'test',
      { start: pos, end: pos },
      () => assert.fail(),
    ),
  );
  return [0, 1, 2, 3, 4].map((i) => grid.tones.filter((v) => v === i).length);
}

function verifyGradientDepth() {
  const grid = make(64, 64);
  const sides = new Uint8Array(4096).fill(1).fill(2, 2048);
  grid.tones.fill(2);
  grid.values.fill(1);
  assert.equal(tonalArea(grid, [region], sides), 0);
  grid.values.fill(2, 2048);
  assert.equal(tonalArea(grid, [region]), 0, 'two roles without a gradient');
  assert.equal(tonalArea(grid, [region], sides), 2048);
  const half = { ...region, height: 32 };
  assert.equal(tonalArea(grid, [half, { ...half, y: 32 }], sides), 0, 'separate faces');
  grid.values.fill(3, 2048);
  assert.equal(tonalArea(grid, [region], sides), 0, 'equal luminance');
  grid.values.fill(2, 2048);
  grid.tones.fill(4, 0, 1024);
  assert.equal(tonalArea(grid, [region], sides), 1024, 'overlapping tone and gradient evidence');
  grid.tones.fill(2);
  grid.values.fill(1, 0, 4032);
  assert.equal(tonalArea(grid, [region], sides), 0, 'one row');
  let state = 17;
  for (let i = 0; i < 4096; i++) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    grid.values[i] = sides[i] = 1 + (state >>> 31);
  }
  assert.equal(tonalArea(grid, [region], sides), 0, 'random specks');
  for (let i = 0; i < 4096; i++) grid.values[i] = sides[i] = 1 + ((i + (i >> 6)) & 1);
  assert.equal(tonalArea(grid, [region], sides), 0, 'checker');
}

export function verifyToneStructure() {
  verifyGradientDepth();
  const ids =
    'heart rear port_blade steelhead eyeshadow forearm xeno7 metallic metal steel dark_IRON_trim'.split(
      ' ',
    );
  for (const settings of probeFinishes(ids)) assert.deepEqual(settings, DEFAULT_CHART_PBR);
  for (const settings of probeFinishes(
    ids,
    ids.map(() => 'metal'),
  ))
    assert.equal(settings.metallic, 0.88);
  assert.deepEqual(histogram(71), [0, 1128, 1973, 995, 0]);
  assert.deepEqual(histogram(72), [0, 1082, 1935, 1079, 0]);
  const grid = make(64, 64);
  grid.values.fill(1);
  grid.tones.fill(2);
  assert.equal(tonalArea(grid, [region]), 0);
  for (let i = 0; i < 4096; i++)
    if (i % 64 === 0 || i % 64 === 63 || i < 64 || i >= 4032) grid.values[i] = 2;
  assert.equal(tonalArea(grid, [region]), 0);
  let state = 17;
  grid.values.fill(1);
  for (let i = 0; i < 4096; i++) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    grid.tones[i] = 1 + (state % 3);
  }
  assert.equal(tonalArea(grid, [region]), 0);
  grid.tones.fill(1, 0, 2048);
  grid.tones.fill(3, 2048);
  assert.equal(tonalArea(grid, [region]), 32 * 64);
}
