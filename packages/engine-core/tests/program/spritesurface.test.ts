import assert from 'node:assert/strict';
import { compileSpriteDocument, parseSpriteSource, SpriteInputError } from '../../src/index';
import { compileExportedModuleTile } from '../../src/compiler/directory/sprite';
import { buildRampLut, sampleRampLut } from '../../src/compiler/sprite/ramp';

// 1. Continuous OKLab ramp LUT interpolates smoothly across 0..4 without posterized bands.
const lut = buildRampLut(['#243242', '#445870', '#6a829c', '#98b2cc', '#d4e6f7']);
const [r0, g0, b0] = sampleRampLut(lut, 0);
const [rMid, gMid, bMid] = sampleRampLut(lut, 1.5);
const [r4, g4, b4] = sampleRampLut(lut, 4);
assert.ok(r0 < rMid && rMid < r4);
assert.ok(g0 < gMid && gMid < g4);
assert.ok(b0 < bMid && bMid < b4);

// 2. Configurable 64 / 128 / 256 canvas sizes compile cleanly with analytical SDF & 4x4 AA.
for (const size of [64, 128, 256] as const) {
  const unit = parseSpriteSource(
    `ashfox 1
sprite orb {
  export material ruby { ramp { mode = auto; base = #d9466b; preset = gem; } }
  profile = item;
  canvas = (${size}px, ${size}px);
  circle body { cx = ${size * 0.5}px; cy = ${size * 0.5}px; radius = ${size * 0.32}px; material = ruby; shade { form = facet; model = gem; light = top_left; contrast = 3; specular = 2; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}`,
    `orb_${size}.ashfox`,
  );
  const built = compileSpriteDocument(
    { masks: unit.masks, materials: unit.materials, item: unit.item! },
    `orb_${size}.ashfox`,
  );
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(built.products[0]!.raster.width, size);
    assert.equal(built.products[0]!.raster.height, size);
  }
}

// 3. Exported module tiles default to 64x64 and preserve roughness/metallic/normalStrength metadata.
const tileModule = `ashfox 1
module blocks {
  export material stone { ramp { mode = auto; base = #6a6e74; preset = stone; } }
  export tile slab {
    roughness = 0.72;
    metallic = 0.15;
    normal_strength = 0.85;
    fill base {
      material = stone;
      pattern voronoi { cells = 12; jitter = 0.6; edge_width = 1px; seed = 7; edge_material = stone; }
    }
  }
}`;
const tile = compileExportedModuleTile(
  new Map([['blocks.ashfox', { path: 'blocks.ashfox', source: tileModule }]]),
  'blocks.ashfox',
  'slab',
);
assert.equal(tile.product.raster.width, 64);
assert.equal(tile.product.raster.height, 64);
assert.equal(tile.roughness, 0.72);
assert.equal(tile.metallic, 0.15);
assert.equal(tile.normalStrength, 0.85);

const duplicateTileFile = 'tiles.ashfox';
for (const [key, first, second] of [
  ['roughness', '0.2', '0.8'],
  ['metallic', '0.1', '0.4'],
  ['normal_strength', '0.5', '1.5'],
  ['canvas', '(64px, 64px)', '(32px, 32px)'],
]) {
  const assignment = `${key} = ${second};`;
  const source = `ashfox 1
module tiles {
  export tile slab {
    ${key} = ${first};
    ${assignment}
  }
}`;
  const offset = source.indexOf(assignment);
  assert.throws(
    () => parseSpriteSource(source, duplicateTileFile),
    (error: unknown) => {
      assert.ok(error instanceof SpriteInputError);
      assert.equal(error.detail.code, 'sprite.syntax');
      assert.equal(error.detail.file, duplicateTileFile);
      assert.equal(error.detail.expected, `unique property ${key}`);
      assert.deepEqual(error.detail.span?.start, { offset, line: 5, column: 5 });
      assert.equal(error.detail.span?.end.offset, offset + assignment.length);
      return true;
    },
  );
}

const explicitTiles = parseSpriteSource(
  `ashfox 1
module tiles {
  export tile slab {
    canvas = (32px, 32px);
    roughness = 20%;
    metallic = 0.4;
    normal_strength = 1.5;
  }
  export tile brick {
    canvas = (128px, 128px);
    roughness = 0.8;
    metallic = 0.1;
    normal_strength = 2;
  }
}`,
  'tiles.ashfox',
);
assert.deepEqual(explicitTiles.tiles, [
  {
    id: 'slab',
    profile: 'tile',
    canvas: [32, 32],
    roughness: 0.2,
    metallic: 0.4,
    normalStrength: 1.5,
    layers: [],
  },
  {
    id: 'brick',
    profile: 'tile',
    canvas: [128, 128],
    roughness: 0.8,
    metallic: 0.1,
    normalStrength: 2,
    layers: [],
  },
]);

console.log('spritesurface: continuous OKLab LUT, 64/128/256 SDF, and 64px module tile verified');
