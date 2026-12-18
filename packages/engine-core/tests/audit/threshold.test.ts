import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_AUDIT_THRESHOLD } from '@ashfox/internal-contracts';
import {
  DEFAULT_ASHFOX_SETTINGS,
  compileSpriteDocument,
  decodePngBytesRgba,
  evaluateAssetQuality,
  evaluateSpriteQuality,
  parseSpriteSource,
} from '../../src';
import { testAtlas, testLayer, testSpec } from '../support/atlas';
import { compileDirectoryWorkspace } from '../support/camera';

const compileSprite = (contrast: number, cx = 32, rx = 22) => {
  const source = `ashfox 1
sprite threshold_item {
  export resource paint : material { ramp { mode = auto; base = #7e99b5; preset = gem; } }
  profile = item;
  canvas = (64px, 64px);
  ellipse body {
    at = (${cx}px, 32px); rx = ${rx}px; ry = ${rx}px;
    material = paint;
    shade { form = round; light = top_left; contrast = ${contrast}; }
  }
  outline edge { mode = sel_out; strength = 1; inner_rim = true; }
}`;
  const parsed = parseSpriteSource(source, 'threshold.ashfox');
  assert.ok(parsed.item);
  const compiled = compileSpriteDocument(
    { masks: parsed.masks, materials: parsed.materials, item: parsed.item },
    'threshold.ashfox',
  );
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const sprite = compiled.products[0];
  assert.ok(sprite);
  return sprite;
};

const modelSource = (y: number, detailed: boolean): string => `ashfox 1
model threshold_block {
${minimalRootRig()}
  resource Skin : surface_contract {
    chart body { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface stone: Skin {
    material = opaque;
    texture atlas {
      atlas = (64px, 64px);
      density = 1;
      background = base;
      background_alpha = 255;
      palette {
        base = (#51565e, #7c828a, #aeb5bf);
        trim = (#3f444c, #5f6670, #c2c8d1);
        ${detailed ? 'moss = (#3a592b, #5b8242, #87b563);' : ''}
      }
      ${detailed ? 'stamp crest { size = (4px, 3px); rect moss { at = (1px, 0px); size = (2px, 3px); fill = moss; } dot moss_2 { at = (0px, 1px); mirror = x; fill = moss; } }' : ''}
      chart body { layout = box;
        fill = base;
        grain = clustered;
        pattern border { paint = trim; width = 1px; edges = ${detailed ? 'all' : 'top'}; }
        pattern ao { strength = 0.25; radius = 0.5u; }
        ${detailed ? 'face north { stamp crest { at = (5px, 6px); protect = true; } }' : ''}
      }
      grain clustered { seed = 101; }
      ${detailed ? 'tone painterly;' : ''}
    }
  }
  component Body {
    requires rig skel: R;
    requires surface skin: Skin;
    bind bone root to skel.root;
    geometry {
      bone root {
        cube body { at = (-8u, ${y}u, -8u); size = (16u, 16u, 16u); surface = skin.body; }
      }
    }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = S;
  use body : Body { skel = R; skin = stone; }
}`;

import { compileDirModel, minimalRootRig } from './harness';

const compileModel = (y: number, detailed = false, waiver = '') => {
  const product = compileDirModel(
    modelSource(y, detailed).replace('model threshold_block {', 'model threshold_block {' + waiver),
    { name: 'audit-threshold', entryName: 'threshold_block' },
  );
  return { model: product.model, telemetry: product.telemetry };
};

type EvaluateAudit = (
  threshold?: number,
) => ReturnType<typeof evaluateSpriteQuality> | ReturnType<typeof evaluateAssetQuality>;

const assertThresholds = (evaluate: EvaluateAudit, defaultPass: boolean): void => {
  const baseline = evaluate();
  const { score, hardGates } = baseline;
  // Both fixtures must exercise the pass/needs_work band, not the hard fail or excellent band.
  assert.ok(
    score >= 50 && score < 85,
    `fixture score ${score} escaped the intermediate grade band`,
  );
  assert.ok(
    hardGates.every((gate) => gate.passed),
    JSON.stringify(hardGates),
  );
  assert.equal(score >= DEFAULT_AUDIT_THRESHOLD, defaultPass);
  assert.equal(baseline.threshold, DEFAULT_AUDIT_THRESHOLD);
  assert.equal(baseline.passed, defaultPass);
  assert.equal(baseline.grade, defaultPass ? 'pass' : 'needs_work');
  assert.deepEqual(evaluate(DEFAULT_AUDIT_THRESHOLD), baseline);

  // In particular, a gate-passing score below 75 is a pass at an explicit inclusive threshold.
  for (const [threshold, passed, grade] of [
    [score - 1, true, 'pass'],
    [score, true, 'pass'],
    [score + 1, false, 'needs_work'],
  ] as const) {
    const report = evaluate(threshold);
    assert.equal(report.threshold, threshold);
    assert.equal(report.score, score);
    assert.deepEqual(report.hardGates, hardGates);
    assert.equal(report.passed, passed);
    assert.equal(report.grade, grade, `score ${score}, threshold ${threshold}`);
  }
};

const assertFailedHardGate = (evaluate: EvaluateAudit, gateId: string): void => {
  const report = evaluate(50);
  assert.equal(report.threshold, 50);
  assert.ok(report.score >= report.threshold, 'fixture must meet the explicit threshold');
  assert.ok(report.hardGates.some((gate) => gate.id === gateId && !gate.passed));
  assert.equal(report.passed, false);
  assert.equal(report.grade, 'fail');
};

const simpleSprite = compileSprite(0);
const shadedSprite = compileSprite(2, 13, 14);
for (const [sprite, defaultPass] of [
  [simpleSprite, false],
  [shadedSprite, true],
] as const) {
  assertThresholds((threshold) => evaluateSpriteQuality(sprite, { threshold }), defaultPass);
}
const overflowingSprite = {
  ...simpleSprite,
  telemetry: { ...simpleSprite.telemetry, clipOverflowCount: 1 },
};
assertFailedHardGate(
  (threshold) => evaluateSpriteQuality(overflowingSprite, { threshold }),
  'clip_containment',
);

const simpleModel = compileModel(0);
const detailedModel = compileModel(0, true);
for (const [input, defaultPass] of [
  [simpleModel, false],
  [detailedModel, true],
] as const) {
  assertThresholds((threshold) => evaluateAssetQuality(input, { threshold }), defaultPass);
}
const ungroundedModel = compileModel(2);
assertFailedHardGate(
  (threshold) => evaluateAssetQuality(ungroundedModel, { threshold }),
  'ground_contact',
);
const reason = 'Suspended display';
const declaration = 'waive ground_contact = "Suspended display";';
const waived = compileModel(2, false, declaration);
const measured = evaluateAssetQuality(ungroundedModel);
const withReason = evaluateAssetQuality(waived, { threshold: 0 });
assert.equal(withReason.score, measured.score);
assert.deepEqual(
  withReason.hardGates,
  measured.hardGates.map((g) => (g.id === 'ground_contact' ? { ...g, waivedReason: reason } : g)),
);
assert.ok(withReason.passed);
for (const bad of [
  declaration.repeat(2),
  declaration.replace(reason, '  '),
  declaration.replace('ground_contact', 'unknown'),
]) {
  assert.throws(() => compileModel(2, false, bad), /asset.invalid-waiver/);
}

// Tile sprite audit overrides: independent thresholds, exact diagnostics, non-tile isolation.
const loadShowcaseTile = (name: string) => {
  const file = path.resolve(__dirname, `../../../../docs/showcase/assets/sprites/${name}.ashfox`);
  const parsed = parseSpriteSource(fs.readFileSync(file, 'utf8'), `${name}.ashfox`);
  assert.ok(parsed.item);
  const compiled = compileSpriteDocument(
    { masks: parsed.masks, materials: parsed.materials, item: parsed.item },
    `${name}.ashfox`,
  );
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  return compiled.products[0]!;
};

const mossBrick = loadShowcaseTile('moss_brick');
const columnBasalt = loadShowcaseTile('column_basalt');
const defaultMossAudit = evaluateSpriteQuality(mossBrick);
assert.equal(defaultMossAudit.passed, true);
assert.deepEqual(
  evaluateSpriteQuality(mossBrick, { settings: DEFAULT_ASHFOX_SETTINGS }),
  defaultMossAudit,
);

const colorFail = evaluateSpriteQuality(columnBasalt, {
  settings: { audit: { maxBlockColors: 10 } },
});
assert.equal(colorFail.passed, false);
assert.match(
  colorFail.hardGates.find((g) => g.id === 'tile_block_colors' && !g.passed)?.message ?? '',
  /14 color clusters, exceeding audit\.maxBlockColors \(10\)/,
);
assert.equal(
  evaluateSpriteQuality(columnBasalt, { settings: { audit: { maxBlockColors: 20 } } }).passed,
  true,
);

// Valid zero confetti ratio fails independently of audit.maxTileNoiseRate.
const confettiFail = evaluateSpriteQuality(mossBrick, {
  settings: { audit: { maxConfettiRatio: 0, maxTileNoiseRate: 1 } },
});
assert.equal(confettiFail.passed, false);
assert.equal(confettiFail.hardGates.find((g) => g.id === 'anti_raw_noise')?.passed, true);
assert.match(
  confettiFail.hardGates.find((g) => g.id === 'tile_confetti_ratio' && !g.passed)?.message ?? '',
  /exceeds audit\.maxConfettiRatio \(0\.00%\)/,
);
assert.equal(
  evaluateSpriteQuality(mossBrick, { settings: { audit: { maxConfettiRatio: 0.05 } } }).passed,
  true,
);

const spreadFail = evaluateSpriteQuality(mossBrick, {
  settings: { audit: { maxGroundLuminanceSpread: 1.8 } },
});
assert.equal(spreadFail.passed, false);
assert.match(
  spreadFail.hardGates.find((g) => g.id === 'tile_luminance_spread' && !g.passed)?.message ?? '',
  /exceeds audit\.maxGroundLuminanceSpread \(1\.800\)/,
);
assert.equal(
  evaluateSpriteQuality(mossBrick, { settings: { audit: { maxGroundLuminanceSpread: 2.5 } } })
    .passed,
  true,
);

// Non-tile sprites are unaffected by tile-only audit overrides.
assert.deepEqual(
  evaluateSpriteQuality(shadedSprite, {
    settings: {
      audit: { maxBlockColors: 2, maxConfettiRatio: 0, maxGroundLuminanceSpread: 1 },
    },
  }),
  evaluateSpriteQuality(shadedSprite),
);

// Decoded terrain atlas PNG changes under blocks.{maxColors,noiseStrength,groundContrastMax}
// while default settings remain byte-identical.
const defaultAtlasPng = testAtlas().baseColorPng.bytes;
assert.equal(
  Buffer.compare(defaultAtlasPng, testAtlas(DEFAULT_ASHFOX_SETTINGS).baseColorPng.bytes),
  0,
);
const grassSlotMetrics = (pngBytes: Uint8Array) => {
  const decoded = decodePngBytesRgba(pngBytes);
  assert.ok(decoded);
  const slot = testLayer('grass_top');
  const { tilePx, gutterPx, slotPx, cols } = testSpec;
  const x0 = (slot % cols) * slotPx + gutterPx;
  const y0 = Math.floor(slot / cols) * slotPx + gutterPx;
  const colors = new Set<number>();
  let minL = 255;
  let maxL = 0;
  for (let y = y0; y < y0 + tilePx; y += 1) {
    for (let x = x0; x < x0 + tilePx; x += 1) {
      const i = (y * decoded.width + x) * 4;
      const r = decoded.rgba[i]!;
      const g = decoded.rgba[i + 1]!;
      const b = decoded.rgba[i + 2]!;
      colors.add((r << 16) | (g << 8) | b);
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (l < minL) minL = l;
      if (l > maxL) maxL = l;
    }
  }
  return { exactColors: colors.size, lumSpan: maxL - minL };
};

const defGrass = grassSlotMetrics(defaultAtlasPng);
const twoColorGrass = grassSlotMetrics(testAtlas({ blocks: { maxColors: 2 } }).baseColorPng.bytes);
const zeroNoiseGrass = grassSlotMetrics(
  testAtlas({ blocks: { noiseStrength: 0 } }).baseColorPng.bytes,
);
const lowContrastGrass = grassSlotMetrics(
  testAtlas({ blocks: { groundContrastMax: 0.02 } }).baseColorPng.bytes,
);
assert.ok(
  defGrass.exactColors > 20,
  `expected continuous default grass, got ${defGrass.exactColors}`,
);
assert.ok(
  twoColorGrass.exactColors <= 2,
  `expected blocks.maxColors=2 to cap colors <= 2, got ${twoColorGrass.exactColors}`,
);
assert.equal(zeroNoiseGrass.exactColors, 1, 'blocks.noiseStrength=0 must flatten noise-only grass');
assert.equal(zeroNoiseGrass.lumSpan, 0);
assert.ok(
  lowContrastGrass.lumSpan < defGrass.lumSpan * 0.5,
  `expected blocks.groundContrastMax=0.02 to shrink contrast (${lowContrastGrass.lumSpan} vs ${defGrass.lumSpan})`,
);

console.log('sprite and model audit threshold boundaries ok');
