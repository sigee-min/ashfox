import { verifyToneStructure } from './tones';
import { testSurfaceCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { srgbChannelToLinear } from '@ashfox/internal-contracts';
import { analyzeSpriteRaster } from '../../src/audit/sprite/stats';
import { floatRgbaToCanonicalRaster } from '../../src/compiler/sprite/alpha';
import { applySmoothOutline } from '../../src/compiler/sprite/outline';
import { createTelemetryDraft } from '../../src/compiler/sprite/track';
import {
  PRESET_PROFILES,
  relativeLuminance,
  rampFromProfile,
  RAMP_PRESETS,
  hexToOklch,
  mixOklabHex,
  oklchToHex,
  shiftHueToward,
} from '../../src/textures/oklch';
import { expandRampFive, generateHueShiftedRamp } from '../../src/textures/paletteRamp';
import { tileMeanSrgb } from '../../src/compiler/structure/tiles/tileSemantics';

import { bakeStructureTile } from '../../src/compiler/structure/mesh/tileBake';
import { paletteRampStops } from '../../src/vfx/oklch';
import { lowerBedrockParticles } from '../../src/vfx/bedrock';
import { simulateVoxelBurst } from '../../src/vfx/particles';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';

verifyToneStructure();
for (const preset of RAMP_PRESETS) {
  for (const base of ['#808080', '#ca7432', '#2e6991', '#649144']) {
    const tones = expandRampFive(generateHueShiftedRamp(base, preset));
    let prev = -1;
    for (const hex of tones) {
      const { l, c } = hexToOklch(hex);
      assert.match(hex, /^#[0-9a-f]{6}$/);
      assert.ok(l > prev, preset + base);
      if (base === '#808080') assert.ok(c < 0.000001);
      prev = l;
    }
  }
}
const hueGap = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);

// Warm pigments retain hue separation when their shadow chroma is reduced.
// Check two non-neutral bases away from gamut clipping at the shadow stop.
for (const base of ['#ca7432', '#ee9944']) {
  const [shadow, anchor] = generateHueShiftedRamp(base, 'warm').map(hexToOklch);
  assert.ok(shadow && anchor);
  assert.ok(hueGap(shadow.h, anchor.h) >= 8);
  assert.ok(shadow.c / anchor.c > 0.82 && shadow.c / anchor.c < 0.86);
}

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
assert.deepEqual(generateHueShiftedRamp('#50565f', 'stone'), ['#1d2735', '#50565f', '#848a91']);
assert.deepEqual(generateHueShiftedRamp('#252525', 'stone'), ['#1c1c1c', '#252525', '#545454']);

const unseen = { shale: { ...PRESET_PROFILES.stone } };
for (const base of ['#50565f', '#80817f', '#252525', '#808080']) {
  const ramp = rampFromProfile(base, unseen.shale);
  assert.deepEqual(ramp, generateHueShiftedRamp(base, 'stone'));
  if (base === '#252525' || base === '#808080')
    for (const stop of ramp) assert.match(stop, /^#([0-9a-f]{2})\1\1$/);
}

// Tinted stone retains a measurable shadow hue on both sides of the neutral axis.
for (const base of ['#727982', '#8e8279']) {
  const [shadow, anchor, light] = generateHueShiftedRamp(base, 'stone');
  assert.equal(anchor, base);
  const dark = hexToOklch(shadow);
  assert.ok(dark.c > 0.025 && dark.c < 0.032);
  assert.ok(hueGap(dark.h, hexToOklch(light).h) > 4);
}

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
    const surf = bakeStructureTile(testSurfaceCatalog, tile, 128);
    const mean = [0, 0, 0];
    let covered = 0;
    for (let i = 0; i < surf.rgba.length; i += 4) {
      if (surf.rgba[i + 3] === 0) continue;
      covered += 1;
      for (let k = 0; k < 3; k += 1) mean[k]! += srgbChannelToLinear(surf.rgba[i + k]! / 255);
    }
    const got = tileMeanSrgb(tile, testSurfaceCatalog)!;
    for (let k = 0; k < 3; k += 1) {
      assert.ok(
        Math.abs(srgbChannelToLinear(got[k]!) - mean[k]! / covered) < 1e-9,
        `${tile} channel ${k}`,
      );
    }
  }
  for (const tile of ['oak_door', 'chest', 'crafting_top', 'timber_trim'] as const) {
    assert.deepEqual(
      tileMeanSrgb(tile, testSurfaceCatalog),
      tileMeanSrgb(tile, testSurfaceCatalog),
      `${tile} seedInvariant horizon albedo must be seed-invariant`,
    );
  }
}

// #1202: selective outline memoizes color conversions per unique rounded source RGB within each pass.
{
  type AnyFn = (...args: unknown[]) => unknown;
  const requireOklch = (): Record<string, unknown> => require('../../src/textures/oklch');
  const requireColor = (): Record<string, unknown> => require('../../src/textures/color');

  const makeOutlineCanvas = (size: number, rgba: Float32Array) => ({
    width: size,
    height: size,
    stage: 'final' as const,
    rgba,
    pixelCtx: {
      shadeOnly: false,
      silhouetteRgb: null,
      ramps: new Map(),
    },
    evidence: null,
    baseTones: null,
    telemetry: createTelemetryDraft(),
  });

  const fillBlock = (
    rgba: Float32Array,
    size: number,
    x0: number,
    y0: number,
    w: number,
    h: number,
    colorAt: (x: number, y: number) => readonly [number, number, number],
  ): void => {
    for (let y = y0; y < y0 + h; y += 1) {
      for (let x = x0; x < x0 + w; x += 1) {
        const [r, g, b] = colorAt(x, y);
        rgba.set([r, g, b, 255], (y * size + x) * 4);
      }
    }
  };

  const countConversions = (
    fn: () => void,
  ): {
    readonly oklch: number;
    readonly parsed: number;
    readonly hexInputs: readonly string[];
  } => {
    const oklchMod = requireOklch();
    const colorMod = requireColor();
    const origOklch = oklchMod.hexToOklch as typeof hexToOklch;
    const origParse = colorMod.parseSurfaceColor as AnyFn;
    const hexInputs: string[] = [];
    let parsed = 0;
    oklchMod.hexToOklch = (hex: string) => {
      hexInputs.push(hex);
      return origOklch(hex);
    };
    colorMod.parseSurfaceColor = (...args: unknown[]) => {
      parsed += 1;
      return origParse(...args);
    };
    try {
      fn();
    } finally {
      oklchMod.hexToOklch = origOklch;
      colorMod.parseSurfaceColor = origParse;
    }
    return { oklch: hexInputs.length, parsed, hexInputs };
  };

  // 1. Repeated border pixels sharing a rounded source RGB convert OKLCH once and separate lit/shadow bias.
  const size = 12;
  const rgbaA = new Float32Array(size * size * 4);
  fillBlock(rgbaA, size, 3, 3, 6, 6, (x, y) =>
    (x + y) % 2 === 0 ? [120.4, 80.4, 40.4] : [119.6, 79.6, 39.6],
  );
  const canvasA = makeOutlineCanvas(size, rgbaA);
  const countsA = countConversions(() =>
    applySmoothOutline(
      canvasA,
      { id: 'edge', op: 'outline', mode: 'sel_out', strength: 2, inner_rim: false },
      null,
    ),
  );
  assert.equal(canvasA.telemetry.outlinePixels, 28);
  assert.equal(countsA.oklch, 1);
  assert.equal(countsA.parsed, 2);
  const litEdge = Array.from(rgbaA.subarray((2 * size + 5) * 4, (2 * size + 5) * 4 + 4));
  const shadowEdge = Array.from(rgbaA.subarray((9 * size + 5) * 4, (9 * size + 5) * 4 + 4));
  assert.equal(litEdge[3], 255);
  assert.equal(shadowEdge[3], 255);
  assert.notDeepEqual(litEdge.slice(0, 3), shadowEdge.slice(0, 3));

  // 2. Rounding and clamping boundaries collapse equal quantized colors and separate distinct ones.
  const rgbaBounds = new Float32Array(18 * 18 * 4);
  fillBlock(rgbaBounds, 18, 2, 2, 3, 3, (x) => (x === 2 ? [-12, 260, 0.4] : [0, 255, 0]));
  fillBlock(rgbaBounds, 18, 7, 2, 3, 3, () => [120.4, 80, 40]);
  fillBlock(rgbaBounds, 18, 12, 2, 3, 3, () => [120.5, 80, 40]);
  const countsBounds = countConversions(() =>
    applySmoothOutline(
      makeOutlineCanvas(18, rgbaBounds),
      { id: 'edge', op: 'outline', mode: 'sel_out', strength: 2, inner_rim: false },
      null,
    ),
  );
  assert.equal(countsBounds.oklch, 3);
  assert.equal(countsBounds.parsed, 6);

  // 3. Cache lifetime is scoped to each pass: repeat passes re-convert and different strengths differ.
  const rgbaB = new Float32Array(size * size * 4);
  fillBlock(rgbaB, size, 3, 3, 6, 6, () => [120, 80, 40]);
  const countsB = countConversions(() =>
    applySmoothOutline(
      makeOutlineCanvas(size, rgbaB),
      { id: 'edge', op: 'outline', mode: 'sel_out', strength: 2, inner_rim: false },
      null,
    ),
  );
  assert.equal(countsB.oklch, 1);
  assert.deepEqual(Array.from(rgbaB.subarray((2 * size + 5) * 4, (2 * size + 5) * 4 + 4)), litEdge);

  const rgbaLight = new Float32Array(size * size * 4);
  fillBlock(rgbaLight, size, 3, 3, 6, 6, () => [195, 205, 220]);
  applySmoothOutline(
    makeOutlineCanvas(size, rgbaLight),
    { id: 'edge', op: 'outline', mode: 'sel_out', strength: 1, inner_rim: false },
    null,
  );
  const rgbaStrong = new Float32Array(size * size * 4);
  fillBlock(rgbaStrong, size, 3, 3, 6, 6, () => [195, 205, 220]);
  applySmoothOutline(
    makeOutlineCanvas(size, rgbaStrong),
    { id: 'edge', op: 'outline', mode: 'sel_out', strength: 3, inner_rim: false },
    null,
  );
  const lightLit = Array.from(rgbaLight.subarray((2 * size + 5) * 4, (2 * size + 5) * 4 + 3));
  const strongLit = Array.from(rgbaStrong.subarray((2 * size + 5) * 4, (2 * size + 5) * 4 + 3));
  assert.notDeepEqual(strongLit, lightLit);

  // 4. Inner rim shares the pass OKLCH cache, caches rim RGB, and respects the luma cutoff.
  const rgbaRimS1 = new Float32Array(size * size * 4);
  fillBlock(rgbaRimS1, size, 3, 3, 6, 6, () => [120, 80, 40]);
  const canvasRimS1 = makeOutlineCanvas(size, rgbaRimS1);
  const countsRimS1 = countConversions(() =>
    applySmoothOutline(
      canvasRimS1,
      { id: 'edge', op: 'outline', mode: 'sel_out', strength: 1, inner_rim: true },
      null,
    ),
  );
  assert.equal(canvasRimS1.telemetry.hasRimHighlight, true);
  assert.equal(countsRimS1.oklch, 1);
  assert.equal(countsRimS1.parsed, 3);

  const rgbaRimS2 = new Float32Array(size * size * 4);
  fillBlock(rgbaRimS2, size, 3, 3, 6, 6, () => [120, 80, 40]);
  const canvasRimS2 = makeOutlineCanvas(size, rgbaRimS2);
  const countsRimS2 = countConversions(() =>
    applySmoothOutline(
      canvasRimS2,
      { id: 'edge', op: 'outline', mode: 'sel_out', strength: 2, inner_rim: true },
      null,
    ),
  );
  assert.equal(canvasRimS2.telemetry.hasRimHighlight, true);
  assert.equal(countsRimS2.oklch, 2);
  assert.equal(countsRimS2.parsed, 3);

  const rgbaRimBright = new Float32Array(size * size * 4);
  fillBlock(rgbaRimBright, size, 3, 3, 6, 6, () => [168, 168, 168]);
  const canvasRimBright = makeOutlineCanvas(size, rgbaRimBright);
  const countsRimBright = countConversions(() =>
    applySmoothOutline(
      canvasRimBright,
      { id: 'edge', op: 'outline', mode: 'sel_out', strength: 1, inner_rim: true },
      null,
    ),
  );
  assert.equal(canvasRimBright.telemetry.hasRimHighlight, false);
  assert.equal(countsRimBright.oklch, 1);
  assert.equal(countsRimBright.parsed, 2);

  // The dark outer edge skips OKLCH, so rim conversion is exercised on a cold cache.
  for (const [green, hex, edge, rim] of [
    [55.49, '#0037ff', [8, 39, 125, 128], [29, 88, 255, 255]],
    [55.5, '#0038ff', [8, 39, 126, 128], [30, 89, 255, 255]],
  ] as const) {
    for (const [mode, innerRim, x, y, expected] of [
      ['sel_out', false, 5, 2, edge],
      ['dark', true, 3, 3, rim],
    ] as const) {
      const rgba = new Float32Array(size * size * 4);
      fillBlock(rgba, size, 3, 3, 6, 6, () => [-12, green, 260]);
      const conversions = countConversions(() =>
        applySmoothOutline(
          makeOutlineCanvas(size, rgba),
          { id: 'edge', op: 'outline', mode, strength: 1, inner_rim: innerRim },
          null,
        ),
      );
      assert.deepEqual(conversions.hexInputs, [hex], mode);

      const pixels = floatRgbaToCanonicalRaster(rgba, size, size).rgba.copy();
      const offset = (y * size + x) * 4;
      assert.deepEqual(Array.from(pixels.subarray(offset, offset + 4)), [...expected], mode);
    }
  }
}

for (const base of ['#82adc5', '#438462', '#a85835']) {
  const ramp = expandRampFive(generateHueShiftedRamp(base, 'organic'));
  const luma = ramp.map(relativeLuminance);
  assert.equal(ramp[2], base);
  assert.ok(luma[4]! - luma[0]! > 0.3);
  for (let i = 1; i < 5; i++) assert.ok(luma[i]! - luma[i - 1]! < 0.09);
}
