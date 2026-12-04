import assert from 'node:assert/strict';
import { compileSpriteDocument, parseSpriteSource, readSpriteDocument } from '../../src/index';
import { compileExportedModuleTile } from '../../src/compiler/directory/sprite';

const spriteWith = (paint: string): string => `ashfox 1
sprite slab {
  profile = tile;
  canvas = (16px, 16px);
  palette { lo = #505860; hi = #707880; }
  paint surface {
    at = (0px, 0px);
    rows = ["ab", "b."];
    colors { a = lo; b = hi; }
    ${paint}
  }
}`;

const docOf = (source: string) => {
  const unit = parseSpriteSource(source, 'slab.ashfox');
  return { masks: unit.masks, materials: unit.materials, stamps: unit.stamps, item: unit.item! };
};

// 1. Paint layers carry authored height and roughness per pixel (base-36 digits, `z` = 1).
const built = compileSpriteDocument(
  docOf(spriteWith('heights = ["0z", "h."]; roughness = ["9a", "z."];')),
  'slab.ashfox',
);
assert.equal(built.ok, true, built.ok ? '' : JSON.stringify(built.diagnostics));
if (!built.ok) throw new Error('expected sprite build');
const evidence = built.products[0]!.evidence;
assert.equal(evidence[0]?.height, 0);
assert.equal(evidence[1]?.height, 1);
assert.equal(evidence[16]?.height, 17 / 35);
assert.equal(evidence[0]?.roughness, 9 / 35);
assert.equal(evidence[16]?.roughness, 1);
assert.equal(evidence[17], null, 'a `.` pixel is left unpainted');

// 2. Paint without surface channels keeps evidence free of them.
const plain = compileSpriteDocument(docOf(spriteWith('')), 'slab.ashfox');
if (!plain.ok) throw new Error('expected plain sprite build');
assert.equal(plain.products[0]!.evidence[0]?.height, undefined);

// 3. Channel rows must match the colour rows: same size, digits only, `.` exactly where rows has it.
for (const bad of [
  'heights = ["0z"];',
  'heights = ["0z", "h"];',
  'heights = ["0z", "hh"];',
  'heights = ["0z", ".."];',
  'roughness = ["0Z", "h."];',
]) {
  assert.throws(() => readSpriteDocument(docOf(spriteWith(bad)), 'slab.ashfox'), /sprite/u, bad);
}

// 4. Module tiles may author their own palette and a 32px canvas.
const tileModule = `ashfox 1
module blocks {
  export tile slab {
    canvas = (32px, 32px);
    palette { stone = #6a6e74; }
    paint base { at = (0px, 0px); rows = ["s"]; colors { s = stone; } heights = ["i"]; }
  }
}`;
const tile = compileExportedModuleTile(
  new Map([['blocks.ashfox', { path: 'blocks.ashfox', source: tileModule }]]),
  'blocks.ashfox',
  'slab',
);
assert.equal(tile.product.raster.width, 32);
assert.equal(tile.product.evidence[0]?.height, 18 / 35);

console.log('spritesurface: paint height/roughness channels verified');
