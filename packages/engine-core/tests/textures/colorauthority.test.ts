import assert from 'node:assert/strict';
import { srgbChannelToLinear } from '@ashfox/internal-contracts';
import { analyzeSpriteRaster } from '../../src/audit/sprite/stats';
import { applySmoothOutline } from '../../src/compiler/sprite/outline';
import {
  RAMP_PRESETS,
  expandRampFive,
  generateHueShiftedRamp,
  hexToOklch,
  mixOklabHex,
  oklchToHex,
  shiftHueToward,
} from '../../src/textures/oklch';
import { tileMeanSrgb } from '../../src/compiler/structure/tiles/tileSemantics';
import { synthesizeProceduralStructureTile } from '../../src/textures/procedural/structure';
import { paletteRampStops } from '../../src/vfx/oklch';
import { lowerBedrockParticles } from '../../src/vfx/bedrock';
import { simulateVoxelBurst } from '../../src/vfx/particles';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';

const hueGap = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);

// #R5-28: an auto ramp never rewrites the authored base, including white, black and primaries.
for (const preset of RAMP_PRESETS) {
  for (const base of [
    '#ffffff',
    '#f4f6f8',
    '#101014',
    '#000000',
    '#ff0000',
    '#2050e0',
    '#9a4e32',
  ]) {
    assert.equal(generateHueShiftedRamp(base, preset)[1], base, `${preset} keeps ${base}`);
    assert.equal(expandRampFive(generateHueShiftedRamp(base, preset))[2], base);
  }
}

// A lifted shadow reaches the rendering floor when the base leaves room. A dark
// base caps the lift and keeps its authored color.
assert.deepEqual(generateHueShiftedRamp('#50565f', 'stone'), ['#1c2835', '#50565f', '#7c8d91']);
assert.deepEqual(generateHueShiftedRamp('#252525', 'stone'), ['#171c21', '#252525', '#4f5556']);

// The cyan seed would stop at [0, 44, 69] with the audit tolerance as its floor.
// The pale seed already clears the rendering floor without a lift.
for (const [seed, expected] of [
  [
    [0, 115, 161],
    [0, 49, 77, 255],
  ],
  [
    [195, 205, 220],
    [44, 49, 57, 255],
  ],
] as const) {
  const size = 3;
  const seedOffset = (size + 1) * 4;
  const outlineOffset = seedOffset + 4;
  const rgba = new Float32Array(size * size * 4);
  rgba.set([...seed, 255], seedOffset);
  applySmoothOutline(
    {
      width: size,
      height: size,
      stage: 'final',
      rgba,
      pixelCtx: {
        width: size,
        height: size,
        wrap: false,
        shadeOnly: false,
        silhouetteRgb: null,
        ramps: new Map(),
      },
      evidence: null,
      baseTones: null,
      telemetry: null,
    },
    { id: 'edge', op: 'outline', mode: 'sel_out', strength: 2, inner_rim: false },
    null,
  );
  assert.deepEqual(Array.from(rgba.subarray(outlineOffset, outlineOffset + 4)), expected);
}

// Values on either side of the audit tolerance and the rendering floor, plus
// the alpha cutoff. The gray at 36 also pins normalization before weighting.
for (const [pixel, luminance, crushRate] of [
  [[35, 35, 35, 127], 0.13725490196078433, 0],
  [[35, 35, 35, 128], 0.13725490196078433, 1],
  [[36, 36, 36, 255], 0.1411764705882353, 0],
  [[0, 44, 69, 255], 0.1429435294117647, 0],
  [[37, 37, 37, 255], 0.1450980392156863, 0],
] as const) {
  const stats = analyzeSpriteRaster(Uint8Array.from(pixel), 1, 1);
  assert.equal(stats.lumP10, luminance);
  assert.equal(stats.darkCrushRate, crushRate);
}

// #R5-29: a 1-degree hue sweep yields continuous shadow and light hues for every preset,
// including across each preset's antipode (target + 180), where the old pull flipped.
for (const preset of RAMP_PRESETS) {
  let prev: readonly [number, number] | null = null;
  for (let h = 0; h <= 360; h += 1) {
    const [shadow, , light] = generateHueShiftedRamp(oklchToHex({ l: 0.6, c: 0.1, h }), preset);
    const cur = [hexToOklch(shadow).h, hexToOklch(light).h] as const;
    if (prev !== null) {
      assert.ok(hueGap(prev[0], cur[0]) < 8, `${preset} shadow hue jumps at ${h}`);
      assert.ok(hueGap(prev[1], cur[1]) < 8, `${preset} light hue jumps at ${h}`);
    }
    prev = cur;
  }
}
for (let target = 0; target < 360; target += 15) {
  const before = shiftHueToward(target + 179, target, 0.3);
  const after = shiftHueToward(target + 181, target, 0.3);
  assert.ok(hueGap(before, after) < 3, `no direction flip at antipode of ${target}`);
}

// #R5-30: OKLab blends cannot invent a hue absent from both endpoints.
{
  // Complementary pair: the midpoint lies on the neutral axis, not on a third hue.
  const mid = hexToOklch(mixOklabHex('#3a7bd5', '#d5943a', 0.5));
  assert.ok(mid.c < 0.03, `complementary midpoint chroma ${mid.c}`);
  // Near-neutral endpoint: its stray hue must not tint the blend.
  const tinted = oklchToHex({ l: 0.55, c: 0.01, h: 140 });
  const red = hexToOklch('#c0392b');
  const blend = hexToOklch(mixOklabHex(tinted, '#c0392b', 0.5));
  assert.ok(hueGap(blend.h, red.h) < 12, `neutral blend hue ${blend.h} vs ${red.h}`);
  // Blue-grey metal toward gold never shows a chromatic green band (hue ~140); the polar
  // LCh blend reached hue ~168 at full average chroma here.
  for (let t = 0.1; t < 1; t += 0.1) {
    const { c, h } = hexToOklch(mixOklabHex('#6f8db0', '#d4a017', t));
    assert.ok(c < 0.03 || hueGap(h, 140) > 40, `metal-gold blend at ${t} is green (${h}, ${c})`);
  }
}

// #R5-33: Bedrock tinting and the baked GLB burst ship the same pre-sampled OKLab stops.
{
  const palette = { name: 'p', core: '#fff2a8', mid: '#ff7a1a', edge: '#7a1f3d', smoke: '#3b3b44' };
  const stops = paletteRampStops(palette, ['core', 'mid', 'edge']);
  assert.equal(stops.length, 6);
  assert.equal(stops[0]!.hex, palette.core);
  assert.equal(stops[stops.length - 1]!.hex, palette.edge);
  assert.equal(stops[2]!.hex, mixOklabHex(palette.core, palette.mid, 0.8));
  for (const recipe of Object.values(compileShowcaseVfxRecipesCached())) {
    const pack = lowerBedrockParticles(recipe);
    recipe.emitters.forEach((emitter, i) => {
      const tint = pack.particles[i]!.spec.particle_effect.components[
        'minecraft:particle_appearance_tinting'
      ] as { readonly color: { readonly gradient: Record<string, string> } } | undefined;
      if (tint === undefined) return;
      const baked = simulateVoxelBurst(emitter, recipe.palette, {
        durationSeconds: recipe.durationSeconds,
        loop: recipe.loop,
      }).paletteColors;
      assert.deepEqual(
        Object.values(tint.color.gradient),
        [...baked],
        `${recipe.name}/${emitter.id}`,
      );
    });
  }
}

// #R5-32: horizon albedo comes from the final 128px procedural texels, averaged in linear RGB.
{
  for (const tile of ['mossy_cobblestone', 'stone_bricks', 'oak_planks']) {
    const surf = synthesizeProceduralStructureTile(tile, 128, 7);
    const mean = [0, 0, 0];
    let covered = 0;
    for (let i = 0; i < surf.rgba.length; i += 4) {
      if (surf.rgba[i + 3] === 0) continue;
      covered += 1;
      for (let k = 0; k < 3; k += 1) mean[k]! += srgbChannelToLinear(surf.rgba[i + k]! / 255);
    }
    const got = tileMeanSrgb(tile, 7)!;
    for (let k = 0; k < 3; k += 1) {
      assert.ok(
        Math.abs(srgbChannelToLinear(got[k]!) - mean[k]! / covered) < 1e-9,
        `${tile} channel ${k}`,
      );
    }
  }
  for (const tile of ['oak_door', 'chest', 'crafting_top', 'timber_trim'] as const) {
    assert.deepEqual(
      tileMeanSrgb(tile, 7),
      tileMeanSrgb(tile, 999),
      `${tile} seedInvariant horizon albedo must be seed-invariant`,
    );
  }
}
