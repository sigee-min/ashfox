import assert from 'node:assert/strict';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import { evaluatePattern, preparePattern } from '../../src/compiler/sprite/patterns';
import type { SpritePatternSpec } from '../../src/project/sprite/contract';
import { checkTilePeriod } from '../../src/project/sprite/readPattern';
import { parseSpriteSource } from '../../src/project/sprite/source';

const build = (pattern: string, profile = 'tile', size = 64) => {
  const file = 'surface.ashfox';
  const source = `ashfox 1
sprite surface {
  export resource stone : material { ramp { mode = explicit; colors = [#123456, #456789, #789abc]; } }
  profile = ${profile};
  canvas = (${size}px, ${size}px);
  fill base {
    material = stone;
    pattern ${pattern}
  }
}`;
  const { masks, materials, item } = parseSpriteSource(source, file);
  return {
    source,
    result: compileSpriteDocument({ masks, materials, item }, file),
  };
};

const reject = (pattern: string, key: string): void => {
  const { source, result } = build(pattern);
  if (result.ok) assert.fail(`accepted ${pattern}`);
  const issue = result.diagnostics[0]!;
  assert.equal(issue.code, 'sprite.contract');
  assert.equal(issue.pointer, `/item/layers/0/pattern/${key}`);
  assert.equal(issue.span?.start.offset, source.indexOf(`${key} =`));
  assert.match(issue.expected, /tile/);
};

for (const axis of ['x', 'y', 'diag_pos', 'diag_neg']) {
  reject(`stripe { axis = ${axis}; period = 9px; width = 3px; }`, 'period');
}
reject('brick { width = 9px; height = 8px; seed = 5; }', 'width');
reject('brick { width = 8px; height = 9px; seed = 5; }', 'height');
reject('brick { width = 8px; height = 64px; seed = 5; }', 'height');
reject('plank { height = 9px; seed = 23; }', 'height');

const accepted = (pattern: string, profile = 'tile', size = 64): void => {
  const { result } = build(pattern, profile, size);
  if (!result.ok) assert.fail(JSON.stringify(result.diagnostics));
};

accepted('brick { width = 16px; height = 8px; stagger = 8px; seed = 5; }');
accepted('brick { width = 8px; height = 64px; stagger = 0px; seed = 5; }');
accepted('plank { height = 16px; joint = 1px; seed = 23; }');
accepted('stripe { axis = diag_neg; period = 128px; width = 3px; }', 'tile', 128);

accepted('stripe { axis = diag_neg; period = 9px; width = 3px; }', 'item');

const stripe = { kind: 'stripe', period: 8, width: 3, offset: 0 } as const;
checkTilePeriod({ ...stripe, axis: 'x' }, 16, 12, 'tile.ashfox', '/pattern');
checkTilePeriod({ ...stripe, axis: 'y' }, 12, 16, 'tile.ashfox', '/pattern');
for (const axis of ['diag_pos', 'diag_neg'] as const) {
  for (const [w, h] of [
    [16, 12],
    [12, 16],
  ]) {
    assert.throws(
      () => checkTilePeriod({ ...stripe, axis }, w, h, 'tile.ashfox', '/pattern'),
      /tile/,
    );
  }
}

const sample = (spec: SpritePatternSpec, w: number, h: number, wrap = true) => {
  const prepared = preparePattern(spec, w, h, wrap);
  return (x: number, y: number) => evaluatePattern(prepared, x, y, 'stone', x, y, w, h);
};

const checkTranslations = (spec: SpritePatternSpec, w: number, h: number): void => {
  const at = sample(spec, w, h);
  const variants = new Set<string>();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const expected = at(x, y);
      variants.add(JSON.stringify(expected));
      assert.deepEqual(at(x - w, y), expected);
      assert.deepEqual(at(x, y + h), expected);
      assert.deepEqual(at(x + w, y - h), expected);
    }
  }
  assert.ok(variants.size > 1);
};

for (const axis of ['x', 'y', 'diag_neg', 'diag_pos'] as const) {
  checkTranslations({ kind: 'stripe', axis, period: 4, width: 2, offset: -3 }, 16, 12);
}
checkTranslations({ kind: 'brick', width: 8, height: 4, stagger: 4, mortar: 1, seed: 5 }, 32, 16);
checkTranslations({ kind: 'plank', height: 8, joint: 1, seed: 23 }, 32, 16);
checkTranslations({ kind: 'dither', mode: 'cluster', density: 0.5, seed: 13 }, 17, 11);
checkTranslations({ kind: 'dither', mode: 'bayer', density: 0.5 }, 17, 11);
for (const axis of ['x', 'y', 'radial'] as const) {
  const gradient = { kind: 'gradient', axis, dither: false } as const;
  checkTranslations({ ...gradient, dither: true, to_material: 'alt' }, 17, 11);
  const at = sample(gradient, 64, 64);
  assert.deepEqual(at(0, 31), at(63, 31));
  assert.deepEqual(at(31, 0), at(31, 63));
  assert.notDeepEqual(at(0, 0), at(31, 31));
}
const ordinary = sample({ kind: 'gradient', axis: 'x', dither: false }, 64, 64, false);
assert.equal(ordinary(0, 0).toneDelta, 0.7);
assert.equal(ordinary(63, 0).toneDelta, -0.7);
