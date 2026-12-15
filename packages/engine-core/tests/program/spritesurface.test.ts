import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { withSha256Hashers } from '../export/hashguard';
import { createSpriteWorkspaceCache } from '../../src/compiler/directory/cache';
import { resolveWorldFloraSprites } from '../../src/compiler/directory/worldFlora';
import {
  compileSpriteDocument,
  parseSpriteSource,
  readSpriteDocument,
  SpriteInputError,
} from '../../src/index';
import { compileWorkspaceSprite } from '../../src/compiler/directory/spriteProducts';
import { compileExportedModuleTile } from '../../src/compiler/directory/sprite';
import { sampleRampLut } from '../../src/compiler/sprite/ramp';
import { buildRampLut } from '../../src/compiler/sprite/rampLut';
import { grainDelta } from '../../src/compiler/sprite/shade';
import { DISABLED_GRAIN } from '../../src/project/sprite/contract';
import { readGrain } from '../../src/project/sprite/readLayer';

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
  export resource ruby : material { ramp { mode = auto; base = #d9466b; preset = gem; } }
  profile = item;
  canvas = (${size}px, ${size}px);
  circle body { at = (${size * 0.5}px, ${size * 0.5}px); radius = ${size * 0.32}px; material = ruby; shade { form = facet; model = gem; light = top_left; contrast = 3; specular = 2; } }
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

// Full blotch coverage applies the target ramp even where the noise saturates.
for (const [profile, seed] of [
  ['tile', 7],
  ['item', 17],
] as const) {
  for (const density of [0, 50, 100]) {
    const file = 'blotch.ashfox';
    const source = `ashfox 1
sprite blotched {
  export resource clay : material { ramp { mode = explicit; colors = [#500000, #a00000, #ff0000]; } }
  export resource moss : material { ramp { mode = explicit; colors = [#005000, #00a000, #00ff00]; } }
  profile = ${profile};
  canvas = (64px, 64px);
  fill ground {
    material = clay;
    pattern blotch { density = ${density}%; scale = 8px; seed = ${seed}; to_material = moss; }
  }
}`;
    const { masks, materials, item } = parseSpriteSource(source, file);
    const built = compileSpriteDocument({ masks, materials, item: item! }, file);
    assert.ok(built.ok);
    const rgba = built.products[0]!.raster.rgba.copy();
    let greenPixels = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 1]! > rgba[i]!) greenPixels++;
    }
    if (density === 50) assert.ok(greenPixels > 0 && greenPixels < 4096);
    else assert.equal(greenPixels, density === 0 ? 0 : 4096, `${profile} at ${density}%`);
  }
}

// 3. Exported module tiles default to 64x64 and preserve roughness/metallic/normalStrength metadata.
const tileModule = `ashfox 1
module blocks {
  export resource stone : material { ramp { mode = auto; base = #6a6e74; preset = stone; } }
  export resource slab : tile {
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

// Alternate roots against the same parsed module, including failed traversals.
const checkSpriteGraphIsolation = () => {
  const sprite = `ashfox 1
sprite orb {
  import "./blocks.ashfox" as blocks;
  profile = item;
  circle body {
    at = (64px, 64px); radius = 32px; material = blocks.stone;
    shade { form = round; light = top_left; contrast = 2; }
  }
}`;
  const files = new Map([
    ['blocks.ashfox', { path: 'blocks.ashfox', source: tileModule }],
    ['orb.ashfox', { path: 'orb.ashfox', source: sprite }],
    [
      'broken.ashfox',
      {
        path: 'broken.ashfox',
        source: `ashfox 1
sprite broken {
  import "./blocks.ashfox" as blocks;
  import "./missing.ashfox" as missing;
  profile = item;
}`,
      },
    ],
  ]);
  const cache = createSpriteWorkspaceCache();
  const buildTile = (id: string) =>
    compileExportedModuleTile(files, 'blocks.ashfox', id, cache.spriteUnits, cache);
  const first = compileWorkspaceSprite(files, 'orb.ashfox', cache);
  assert.ok(first.result.ok);
  assert.deepEqual(first.paths, ['blocks.ashfox', 'orb.ashfox']);
  const blocks = cache.spriteUnits.get('blocks.ashfox');
  assert.ok(blocks);
  assert.deepEqual(buildTile('slab').product.png, tile.product.png);
  assert.equal(cache.spriteUnits.get('blocks.ashfox'), blocks);
  assert.throws(() => buildTile('absent'), /Missing exported tile "absent" in blocks\.ashfox/);

  const failed = compileWorkspaceSprite(files, 'broken.ashfox', cache);
  assert.ok(!failed.result.ok);
  assert.equal(failed.result.diagnostics[0]!.actual, 'Missing or ignored source: missing.ashfox');
  assert.deepEqual(failed.paths, ['blocks.ashfox']);
  cache.spriteProducts.clear();
  const again = compileWorkspaceSprite(files, 'orb.ashfox', cache);
  assert.ok(again.result.ok);
  assert.deepEqual(again.paths, first.paths);
  assert.deepEqual(again.result.products[0]!.png, first.result.products[0]!.png);
};
checkSpriteGraphIsolation();

const countSymbolHashes = <T>(path: string, run: () => T) => {
  const hashes: string[] = [];
  const result = withSha256Hashers(
    null,
    (text) => {
      if (text.startsWith(path + ':')) hashes.push(text.slice(path.length + 1));
      return {
        hex: createHash('sha256').update(text).digest('hex'),
        byteLength: Buffer.byteLength(text),
      };
    },
    run,
  );
  return { result, hashes: hashes.sort() };
};

{
  const path = 'blocks.ashfox';
  const files = new Map([[path, { path, source: tileModule }]]);
  const { result, hashes } = countSymbolHashes(path, () =>
    compileExportedModuleTile(files, path, 'slab'),
  );
  assert.deepEqual(hashes, ['stone']);
  assert.deepEqual(result.product.raster.rgba.copy(), tile.product.raster.rgba.copy());
  assert.throws(() => compileExportedModuleTile(files, path, 'absent'), /Missing exported tile/);
}

{
  const folder = 'assets/sprites/flora';
  const path = `${folder}/shared.ashfox`;
  const source = `ashfox 1
module shared {
  export resource leaf : material { ramp { mode = auto; base = #509448; preset = warm; } }
  export resource blade : mask {
    size = (16px, 16px);
    ellipse shape { at = (8px, 8px); rx = 5px; ry = 7px; }
  }
}`;
  const files = new Map([[path, { path, source }]]);
  const ids = ['short_grass', 'tall_grass'] as const;
  for (const [i, id] of ids.entries()) {
    const entry = `${folder}/${id}.ashfox`;
    files.set(entry, {
      path: entry,
      source: `ashfox 1
sprite ${id} {
  import "./shared.ashfox" as shared;
  profile = item;
  canvas = (64px, 64px);
  part stem {
    mask = shared.blade; material = shared.leaf; at = (${20 + i * 8}px, 20px);
    shade { form = round; light = top_left; contrast = 2; }
  }
}`,
    });
  }
  // Enumerating a source record marks a spread even if its symbol was memoized.
  const shared = parseSpriteSource(source, path);
  const copies: string[] = [];
  const trackCopies = (declaration: Record<string, unknown>) =>
    new Proxy(declaration, {
      ownKeys(target) {
        copies.push(String(target.id));
        return Reflect.ownKeys(target);
      },
    });
  const tracked = {
    ...shared,
    masks: shared.masks.map(trackCopies),
    materials: shared.materials.map(trackCopies),
  };
  const workspace = createSpriteWorkspaceCache();
  workspace.spriteUnits.set(path, tracked);
  const { result, hashes } = countSymbolHashes(path, () =>
    resolveWorldFloraSprites(files, workspace),
  );
  assert.deepEqual(copies.sort(), ['blade', 'leaf']);
  assert.deepEqual(hashes, ['blade', 'leaf']);
  const cache = createSpriteWorkspaceCache();
  for (const id of ids) {
    const entry = `${folder}/${id}.ashfox`;
    const cached = compileWorkspaceSprite(files, entry, cache).result;
    assert.ok(cached.ok);
    const pixels = cached.products[0]!.raster.rgba.copy();
    assert.deepEqual(result.floraSprites.get(id)!.raster.rgba.copy(), pixels);
    const uncached = countSymbolHashes(
      path,
      () =>
        compileWorkspaceSprite(files, entry, {
          ...createSpriteWorkspaceCache(),
          spriteUnits: cache.spriteUnits,
        }).result,
    );
    assert.deepEqual(uncached.hashes, ['blade', 'leaf']);
    assert.ok(uncached.result.ok);
    assert.deepEqual(uncached.result.products[0]!.raster.rgba.copy(), pixels);
  }
  assert.notDeepEqual(result.floraSprites.get(ids[0])!.png, result.floraSprites.get(ids[1])!.png);
}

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
  export resource slab : tile {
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
  export resource slab : tile {
    canvas = (32px, 32px);
    roughness = 20%;
    metallic = 0.4;
    normal_strength = 1.5;
  }
  export resource brick : tile {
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

// 4. Canonical DISABLED_GRAIN constant is frozen and shared across reader and compiler paths.
assert.equal(Object.isFrozen(DISABLED_GRAIN), true);
assert.deepEqual(DISABLED_GRAIN, { mode: 'none', amount: 0, seed: 0 });
assert.equal(Reflect.set(DISABLED_GRAIN, 'amount', 1), false);
assert.equal(DISABLED_GRAIN.amount, 0);
assert.equal(readGrain('grain.ashfox', undefined, '/layers/0/grain'), DISABLED_GRAIN);
assert.equal(
  readGrain('grain.ashfox', { mode: 'none', amount: 0, seed: 0 }, '/layers/0/grain'),
  DISABLED_GRAIN,
);
const seededNone = readGrain(
  'grain.ashfox',
  { mode: 'none', amount: 0, seed: 7 },
  '/layers/0/grain',
);
assert.deepEqual(seededNone, { mode: 'none', amount: 0, seed: 7 });
for (const [x, y] of [
  [0, 0],
  [17, 29],
  [63, 63],
] as const) {
  assert.equal(grainDelta(DISABLED_GRAIN, x, y), 0);
  assert.equal(grainDelta(seededNone, x, y), 0);
}
for (const badGrain of [
  { mode: 'noise', amount: 1, seed: 0 },
  { mode: 'none', amount: -1, seed: 0 },
  { mode: 'none', amount: 3, seed: 0 },
  { mode: 'none', axis: 'horizontal', amount: 0, seed: 0 },
  { mode: 'directional', amount: 1, seed: 0 },
]) {
  assert.throws(
    () => readGrain('grain.ashfox', badGrain, '/layers/0/grain'),
    (error: unknown) =>
      error instanceof SpriteInputError && error.detail.code === 'sprite.contract',
  );
}

const grainSprite = (grainDecl: string): string => `ashfox 1
sprite plate {
  export resource stone : material { ramp { mode = auto; base = #6a727c; preset = stone; } }
  export resource trim : material { ramp { mode = auto; base = #9aa4b0; preset = metal; } }
  profile = tile;
  canvas = (64px, 64px);
  fill base {
    material = stone;
    pattern solid {}
    ${grainDecl}
  }
  rect panel {
    at = (8px, 8px); size = (48px, 48px);
    material = trim;
    shade { form = flat; }
    ${grainDecl}
  }
  pattern overlay {
    material = stone;
    pattern stripe { axis = x; period = 8px; width = 2px; offset = 0px; }
    clip = occupied;
    alpha = 0.5;
  }
}`;

const implicitParsed = parseSpriteSource(grainSprite(''), 'implicit.ashfox');
const explicitParsed = parseSpriteSource(
  grainSprite('grain none { amount = 0; seed = 0; }'),
  'explicit.ashfox',
);
const activeParsed = parseSpriteSource(
  grainSprite('grain soft { amount = 2; seed = 7; }'),
  'active.ashfox',
);
const implicitDoc = readSpriteDocument(
  { masks: implicitParsed.masks, materials: implicitParsed.materials, item: implicitParsed.item! },
  'implicit.ashfox',
);
const explicitDoc = readSpriteDocument(
  { masks: explicitParsed.masks, materials: explicitParsed.materials, item: explicitParsed.item! },
  'explicit.ashfox',
);
for (const doc of [implicitDoc, explicitDoc]) {
  const fillLayer = doc.item.layers[0]!;
  const shapeLayer = doc.item.layers[1]!;
  assert.equal(fillLayer.op, 'fill');
  assert.equal(shapeLayer.op, 'shape');
  if (fillLayer.op === 'fill') assert.equal(fillLayer.grain, DISABLED_GRAIN);
  if (shapeLayer.op === 'shape') assert.equal(shapeLayer.grain, DISABLED_GRAIN);
}
const implicitBuilt = compileSpriteDocument(
  {
    masks: implicitParsed.masks,
    materials: implicitParsed.materials,
    item: implicitParsed.item!,
  },
  'implicit.ashfox',
);
const explicitBuilt = compileSpriteDocument(
  {
    masks: explicitParsed.masks,
    materials: explicitParsed.materials,
    item: explicitParsed.item!,
  },
  'explicit.ashfox',
);
const activeBuilt = compileSpriteDocument(
  { masks: activeParsed.masks, materials: activeParsed.materials, item: activeParsed.item! },
  'active.ashfox',
);
assert.equal(implicitBuilt.ok && explicitBuilt.ok && activeBuilt.ok, true);
if (implicitBuilt.ok && explicitBuilt.ok && activeBuilt.ok) {
  const impProd = implicitBuilt.products[0]!;
  const expProd = explicitBuilt.products[0]!;
  const actProd = activeBuilt.products[0]!;
  assert.equal(Buffer.compare(impProd.raster.rgba.copy(), expProd.raster.rgba.copy()), 0);
  assert.equal(
    Buffer.compare(impProd.stages.grain.rgba.copy(), impProd.stages.shade.rgba.copy()),
    0,
  );
  assert.notEqual(Buffer.compare(impProd.raster.rgba.copy(), actProd.raster.rgba.copy()), 0);
}

console.log('spritesurface: continuous OKLab LUT, 64/128/256 SDF, and 64px module tile verified');
