import assert from 'node:assert/strict';
import { compileDirectoryVfx } from '../../src/compiler/directory/vfx';
import { VfxInputError } from '../../src/project/vfx/contract';
import { compileVfxRecipe } from '../../src/vfx/compile';
import {
  DEFAULT_VFX_BUDGET,
  type VfxElementSpec,
  type VfxRecipe,
  type VfxTextureKind,
} from '../../src/vfx/contract';
import { stdVfxPalette } from '../support/vfxpalette';
import { preflightVfxTextureBudget } from '../../src/vfx/texBudget';

const element = (
  width: number,
  height: number,
  frames?: number,
  kind: VfxTextureKind = 'radial_flare',
): VfxElementSpec => ({
  id: `el_${width}x${height}`,
  startTime: 0,
  endTime: 0.4,
  blendMode: 'additive',
  primitive: { kind: 'ring', innerRadius: 2, outerRadius: 6, segments: 12 },
  texture: { kind, width, height, blendMode: 'additive', seed: 1 },
  ...(frames === undefined
    ? {}
    : {
        dissolve: {
          mode: 'directional_wipe',
          frames,
          edgeWidth: 0.08,
          edgeGlowRole: 'core',
          seed: 1,
        },
      }),
  colorRole: 'core',
  scaleCurve: [],
});

const max = DEFAULT_VFX_BUDGET.maxEstimatedGlbBytes;

// 1. Boundary on the existing budget: a 4x3 dissolve atlas of 109x133 cells (12 frames) puts the
//    texture floor (512 + round(436*399*4*0.22)) exactly at the budget; a raw 281x454 raster
//    (512 + round(281*454*4*0.3)) lands exactly one byte over it.
assert.equal(preflightVfxTextureBudget([element(109, 133, 12)]), undefined);
assert.equal(
  preflightVfxTextureBudget([element(281, 454)]),
  `estimatedGlbBytes ${max + 1} exceeds max ${max}`,
);
assert.equal(
  preflightVfxTextureBudget([element(109, 133, 12)], {
    ...DEFAULT_VFX_BUDGET,
    maxEstimatedGlbBytes: max - 1,
  }),
  `estimatedGlbBytes ${max} exceeds max ${max - 1}`,
);

// 2. Passing recipes keep the planned dimensions and the same texture estimate the stats report.
const passing: VfxRecipe = {
  schema: 'ashfox 1',
  kind: 'vfx',
  name: 'preflight_ok',
  durationSeconds: 0.6,
  fps: 30,
  loop: 'once',
  palette: stdVfxPalette('EmberSolar'),
  elements: [element(32, 32, 9)],
  emitters: [],
};
const compiled = compileVfxRecipe(passing);
const atlas = compiled.elements[0]!.dissolveAtlas!;
assert.deepEqual([atlas.atlasWidth, atlas.atlasHeight, atlas.frameCount], [96, 96, 9]);
assert.equal(compiled.stats.textureBytes, Math.round(96 * 96 * 4 * 0.22));

// 3. Rejection happens before any raster synthesis or atlas bake: the first element carries a
//    texture kind synthesis cannot sample, so reaching compileElement would throw a different
//    error. The 512x512 x 24-frame atlas behind it (25 MiB) is never allocated.
const oversized: VfxRecipe = {
  ...passing,
  name: 'preflight_reject',
  elements: [element(8, 8, undefined, 'not_a_texture' as VfxTextureKind), element(512, 512, 24)],
};
assert.throws(
  () => compileVfxRecipe(oversized),
  (err: unknown) =>
    err instanceof RangeError &&
    /^VFX texture budget: estimatedGlbBytes \d+ exceeds max 153600\.$/.test(err.message),
);

// 4. The directory compiler fails closed with the existing `vfx.audit` budget diagnostic.
const source = `ashfox 1
vfx big_fx {
  duration = 0.6s; fps = 30; loop = once;
  palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }
  element arc : slash_arc { at = 0s..0.4s; blend = additive; radius = 6u..14u; texture slash_streak { width = 512; height = 512; seed = 3; } dissolve directional_wipe { frames = 24; edge_glow = core; } }
}`;
assert.throws(
  () =>
    compileDirectoryVfx(
      new Map([['vfx/big.ashfox', { path: 'vfx/big.ashfox', source }]]),
      'vfx/big.ashfox',
    ),
  (err: unknown) =>
    err instanceof VfxInputError &&
    err.detail.code === 'vfx.audit' &&
    err.detail.pointer === 'budget' &&
    /^estimatedGlbBytes \d+ exceeds max 153600$/.test(err.detail.actual),
);

console.log('vfx texture budget preflight tests ok');
