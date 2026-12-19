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
import { compileDirModel, minimalRootRig } from './harness';

const compileSprite = (contrast: number, cx = 32, rx = 22) => {
  const source = `ashfox 1
sprite threshold_item {
  export resource paint : material { ramp { mode = auto; base = #7e99b5; preset = gem; } }
  profile = item; canvas = (64px, 64px);
  ellipse body {
    at = (${cx}px, 32px); rx = ${rx}px; ry = ${rx}px; material = paint;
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
  assert.ok(compiled.ok);
  return compiled.products[0]!;
};

const compileModel = (y: number, waiver = '') => {
  const source = `ashfox 1
model threshold_block {
  ${waiver}
  ${minimalRootRig()}
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface stone: Skin {
    material = opaque;
    texture atlas {
      atlas = (64px, 64px); density = 1; background = base; background_alpha = 255;
      palette { base = (#51565e, #7c828a, #aeb5bf); trim = (#3f444c, #5f6670, #c2c8d1); }
      chart body { layout = box; fill = base; grain = clustered; pattern border { paint = trim; width = 1px; edges = top; } }
      grain clustered { seed = 101; }
    }
  }
  component Body {
    requires rig skel: R; requires surface skin: Skin; bind bone root to skel.root;
    geometry { bone root { cube body { at = (-8u, ${y}u, -8u); size = (16u, 16u, 16u); surface = skin.body; } } }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = S;
  use body : Body { skel = R; skin = stone; }
}`;
  const product = compileDirModel(source, {
    name: 'audit-threshold',
    entryName: 'threshold_block',
  });
  return { model: product.model, telemetry: product.telemetry };
};

// Inclusive threshold boundary + failed hard gate override.
const sprite = compileSprite(0);
const base = evaluateSpriteQuality(sprite);
assert.equal(base.threshold, DEFAULT_AUDIT_THRESHOLD);
assert.equal(evaluateSpriteQuality(sprite, { threshold: base.score }).passed, true);
assert.equal(evaluateSpriteQuality(sprite, { threshold: base.score + 1 }).passed, false);
assert.equal(
  evaluateSpriteQuality(
    { ...sprite, telemetry: { ...sprite.telemetry, clipOverflowCount: 1 } },
    { threshold: 50 },
  ).grade,
  'fail',
);

// Ground contact hard gate + waiver contract + invalid waiver rejection.
const ungrounded = compileModel(2);
assert.equal(evaluateAssetQuality(ungrounded, { threshold: 50 }).grade, 'fail');
const waived = compileModel(2, 'waive ground_contact = "Suspended display";');
assert.equal(evaluateAssetQuality(waived, { threshold: 0 }).passed, true);
for (const bad of ['waive ground_contact = "  ";', 'waive unknown = "x";']) {
  assert.throws(() => compileModel(2, bad), /asset.invalid-waiver/);
}

// Tile sprite audit overrides & terrain atlas block settings.
const loadTile = (name: string) => {
  const file = path.resolve(__dirname, `../../../../docs/showcase/assets/sprites/${name}.ashfox`);
  const parsed = parseSpriteSource(fs.readFileSync(file, 'utf8'), `${name}.ashfox`);
  assert.ok(parsed.item);
  const compiled = compileSpriteDocument(
    { masks: parsed.masks, materials: parsed.materials, item: parsed.item },
    `${name}.ashfox`,
  );
  assert.ok(compiled.ok);
  return compiled.products[0]!;
};
const moss = loadTile('moss_brick');
assert.equal(evaluateSpriteQuality(moss).passed, true);
assert.equal(
  evaluateSpriteQuality(moss, { settings: { audit: { maxConfettiRatio: 0, maxTileNoiseRate: 1 } } })
    .passed,
  false,
);
assert.equal(
  evaluateSpriteQuality(loadTile('column_basalt'), { settings: { audit: { maxBlockColors: 10 } } })
    .passed,
  false,
);

const defPng = testAtlas().baseColorPng.bytes;
assert.equal(Buffer.compare(defPng, testAtlas(DEFAULT_ASHFOX_SETTINGS).baseColorPng.bytes), 0);
const decoded = decodePngBytesRgba(testAtlas({ blocks: { noiseStrength: 0 } }).baseColorPng.bytes);
assert.ok(decoded);
const slot = testLayer('grass_top');
const x0 = (slot % testSpec.cols) * testSpec.slotPx + testSpec.gutterPx;
const y0 = Math.floor(slot / testSpec.cols) * testSpec.slotPx + testSpec.gutterPx;
const colors = new Set<number>();
for (let y = y0; y < y0 + testSpec.tilePx; y += 1) {
  for (let x = x0; x < x0 + testSpec.tilePx; x += 1) {
    const i = (y * decoded.width + x) * 4;
    colors.add((decoded.rgba[i]! << 16) | (decoded.rgba[i + 1]! << 8) | decoded.rgba[i + 2]!);
  }
}
assert.equal(colors.size, 1);
console.log('sprite and model audit threshold boundaries ok');
