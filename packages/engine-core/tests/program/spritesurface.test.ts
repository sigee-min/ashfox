import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { createSpriteWorkspaceCache } from '../../src/compiler/directory/cache';
import { compileExportedModuleTile } from '../../src/compiler/directory/sprite';
import { compileWorkspaceSprite } from '../../src/compiler/directory/spriteProducts';
import { resolveWorldFloraSprites } from '../../src/compiler/directory/worldFlora';
import { sampleRampLut } from '../../src/compiler/sprite/ramp';
import { buildRampLut } from '../../src/compiler/sprite/rampLut';
import { grainDelta } from '../../src/compiler/sprite/shade';
import {
  compileSpriteDocument,
  parseSpriteSource,
  readSpriteDocument,
  SpriteInputError,
} from '../../src/index';
import { DISABLED_GRAIN } from '../../src/project/sprite/contract';
import { readGrain } from '../../src/project/sprite/readLayer';
import { sha256Digest, sha256Utf8ChunksDigest } from '../../src/provenance/digest';
import { withSha256Hashers } from '../export/hashguard';

const refHash = (v: string) => `sha256:${createHash('sha256').update(v).digest('hex')}`;
const compileSrc = (source: string, file: string) => {
  const { masks, materials, item } = parseSpriteSource(source, file);
  return compileSpriteDocument({ masks, materials, item: item! }, file);
};

// 1. OKLab ramp LUT, 64/128/256 SDF canvases & blotch coverage
{
  const lut = buildRampLut(['#243242', '#445870', '#6a829c', '#98b2cc', '#d4e6f7']);
  const [r0, g0, b0] = sampleRampLut(lut, 0),
    [rM, gM, bM] = sampleRampLut(lut, 1.5),
    [r4, g4, b4] = sampleRampLut(lut, 4);
  assert.ok(r0 < rM && rM < r4 && g0 < gM && gM < g4 && b0 < bM && bM < b4);
  for (const size of [64, 128, 256] as const) {
    const built = compileSrc(
      `ashfox 1\nsprite orb { export resource ruby : material { ramp { mode = auto; base = #d9466b; preset = gem; } } profile = item; canvas = (${size}px, ${size}px); circle body { at = (${size * 0.5}px, ${size * 0.5}px); radius = ${size * 0.32}px; material = ruby; shade { form = facet; model = gem; light = top_left; contrast = 3; specular = 2; } } outline rim { mode = sel_out; strength = 2; inner_rim = true; } }`,
      `orb_${size}.ashfox`,
    );
    assert.ok(
      built.ok &&
        built.products[0]!.raster.width === size &&
        built.products[0]!.raster.height === size,
    );
  }
  for (const [profile, seed] of [
    ['tile', 7],
    ['item', 17],
  ] as const) {
    for (const density of [0, 50, 100]) {
      const built = compileSrc(
        `ashfox 1\nsprite blotched { export resource clay : material { ramp { mode = explicit; colors = [#500000, #a00000, #ff0000]; } } export resource moss : material { ramp { mode = explicit; colors = [#005000, #00a000, #00ff00]; } } profile = ${profile}; canvas = (64px, 64px); fill ground { material = clay; pattern blotch { density = ${density}%; scale = 8px; seed = ${seed}; to_material = moss; } } }`,
        'blotch.ashfox',
      );
      assert.ok(built.ok);
      const rgba = built.products[0]!.raster.rgba.copy();
      let green = 0;
      for (let i = 0; i < rgba.length; i += 4) if (rgba[i + 1]! > rgba[i]!) green++;
      if (density === 50) assert.ok(green > 0 && green < 4096);
      else assert.equal(green, density === 0 ? 0 : 4096);
    }
  }
}

// 2. Module tiles, workspace graph isolation, symbol-hash memoization & duplicate tile properties
const countSymbolHashes = <T>(p: string, run: () => T) => {
  const hashes: string[] = [];
  const result = withSha256Hashers(
    null,
    (text) => {
      if (text.startsWith(`${p}:`)) hashes.push(text.slice(p.length + 1));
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
  const tileModule =
    'ashfox 1\nmodule blocks { export resource stone : material { ramp { mode = auto; base = #6a6e74; preset = stone; } } export resource slab : tile { roughness = 0.72; metallic = 0.15; normal_strength = 0.85; fill base { material = stone; pattern voronoi { cells = 12; jitter = 0.6; edge_width = 1px; seed = 7; edge_material = stone; } } } }';
  const tileFiles = new Map([['blocks.ashfox', { path: 'blocks.ashfox', source: tileModule }]]);
  const tile = compileExportedModuleTile(tileFiles, 'blocks.ashfox', 'slab');
  assert.deepEqual(
    [
      tile.product.raster.width,
      tile.product.raster.height,
      tile.roughness,
      tile.metallic,
      tile.normalStrength,
    ],
    [64, 64, 0.72, 0.15, 0.85],
  );

  const files = new Map([
    ['blocks.ashfox', { path: 'blocks.ashfox', source: tileModule }],
    [
      'orb.ashfox',
      {
        path: 'orb.ashfox',
        source:
          'ashfox 1\nsprite orb { import "./blocks.ashfox" as blocks; profile = item; circle body { at = (64px, 64px); radius = 32px; material = blocks.stone; shade { form = round; light = top_left; contrast = 2; } } }',
      },
    ],
    [
      'broken.ashfox',
      {
        path: 'broken.ashfox',
        source:
          'ashfox 1\nsprite broken { import "./blocks.ashfox" as blocks; import "./missing.ashfox" as missing; profile = item; }',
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
  assert.ok(blocks && cache.spriteUnits.get('blocks.ashfox') === blocks);
  assert.deepEqual(buildTile('slab').product.png, tile.product.png);
  assert.throws(() => buildTile('absent'), /Missing exported tile "absent" in blocks\.ashfox/);
  const failed = compileWorkspaceSprite(files, 'broken.ashfox', cache);
  assert.ok(
    !failed.result.ok &&
      failed.result.diagnostics[0]!.actual === 'Missing or ignored source: missing.ashfox',
  );
  assert.deepEqual(failed.paths, ['blocks.ashfox']);
  cache.spriteProducts.clear();
  const again = compileWorkspaceSprite(files, 'orb.ashfox', cache);
  assert.ok(again.result.ok);
  assert.deepEqual(
    [again.paths, again.result.products[0]!.png],
    [first.paths, first.result.products[0]!.png],
  );

  const hashed = countSymbolHashes('blocks.ashfox', () =>
    compileExportedModuleTile(tileFiles, 'blocks.ashfox', 'slab'),
  );
  assert.deepEqual(
    [hashed.hashes, hashed.result.product.raster.rgba.copy()],
    [['stone'], tile.product.raster.rgba.copy()],
  );
  assert.throws(
    () => compileExportedModuleTile(tileFiles, 'blocks.ashfox', 'absent'),
    /Missing exported tile/,
  );

  const folder = 'assets/sprites/flora',
    sharedPath = `${folder}/shared.ashfox`;
  const sharedSrc =
    'ashfox 1\nmodule shared { export resource leaf : material { ramp { mode = auto; base = #509448; preset = warm; } } export resource blade : mask { size = (16px, 16px); ellipse shape { at = (8px, 8px); rx = 5px; ry = 7px; } } }';
  const floraFiles = new Map([[sharedPath, { path: sharedPath, source: sharedSrc }]]);
  const ids = ['short_grass', 'tall_grass'] as const;
  ids.forEach((id, i) =>
    floraFiles.set(`${folder}/${id}.ashfox`, {
      path: `${folder}/${id}.ashfox`,
      source: `ashfox 1\nsprite ${id} { import "./shared.ashfox" as shared; profile = item; canvas = (64px, 64px); part stem { mask = shared.blade; material = shared.leaf; at = (${20 + i * 8}px, 20px); shade { form = round; light = top_left; contrast = 2; } } }`,
    }),
  );
  const shared = parseSpriteSource(sharedSrc, sharedPath),
    copies: string[] = [];
  const track = (decl: Record<string, unknown>) =>
    new Proxy(decl, {
      ownKeys(t) {
        copies.push(String(t.id));
        return Reflect.ownKeys(t);
      },
    });
  const ws = createSpriteWorkspaceCache();
  ws.spriteUnits.set(sharedPath, {
    ...shared,
    masks: shared.masks.map(track),
    materials: shared.materials.map(track),
  });
  const { result, hashes } = countSymbolHashes(sharedPath, () =>
    resolveWorldFloraSprites(floraFiles, ws),
  );
  assert.deepEqual(
    [copies.sort(), hashes],
    [
      ['blade', 'leaf'],
      ['blade', 'leaf'],
    ],
  );
  const cache2 = createSpriteWorkspaceCache();
  for (const id of ids) {
    const entry = `${folder}/${id}.ashfox`;
    const cached = compileWorkspaceSprite(floraFiles, entry, cache2).result;
    assert.ok(cached.ok);
    const pixels = cached.products[0]!.raster.rgba.copy();
    assert.deepEqual(result.floraSprites.get(id)!.raster.rgba.copy(), pixels);
    const unc = countSymbolHashes(
      sharedPath,
      () =>
        compileWorkspaceSprite(floraFiles, entry, {
          ...createSpriteWorkspaceCache(),
          spriteUnits: cache2.spriteUnits,
        }).result,
    );
    assert.ok(unc.result.ok);
    assert.deepEqual(
      [unc.hashes, unc.result.products[0]!.raster.rgba.copy()],
      [['blade', 'leaf'], pixels],
    );
  }
  assert.notDeepEqual(result.floraSprites.get(ids[0])!.png, result.floraSprites.get(ids[1])!.png);

  for (const [key, firstVal, secondVal] of [
    ['roughness', '0.2', '0.8'],
    ['metallic', '0.1', '0.4'],
    ['normal_strength', '0.5', '1.5'],
    ['canvas', '(64px, 64px)', '(32px, 32px)'],
  ]) {
    const assign = `${key} = ${secondVal};`;
    const src = `ashfox 1\nmodule tiles {\n  export resource slab : tile {\n    ${key} = ${firstVal};\n    ${assign}\n  }\n}`;
    const off = src.indexOf(assign);
    assert.throws(
      () => parseSpriteSource(src, 'tiles.ashfox'),
      (e: unknown) =>
        e instanceof SpriteInputError &&
        e.detail.code === 'sprite.syntax' &&
        e.detail.file === 'tiles.ashfox' &&
        e.detail.expected === `unique property ${key}` &&
        e.detail.span?.start.offset === off &&
        e.detail.span?.start.line === 5 &&
        e.detail.span?.start.column === 5 &&
        e.detail.span?.end.offset === off + assign.length,
    );
  }
  assert.deepEqual(
    parseSpriteSource(
      'ashfox 1\nmodule tiles { export resource slab : tile { canvas = (32px, 32px); roughness = 20%; metallic = 0.4; normal_strength = 1.5; } export resource brick : tile { canvas = (128px, 128px); roughness = 0.8; metallic = 0.1; normal_strength = 2; } }',
      'tiles.ashfox',
    ).tiles,
    [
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
    ],
  );
}

// 3. Canonical DISABLED_GRAIN constant & grain parity
{
  assert.ok(
    Object.isFrozen(DISABLED_GRAIN) &&
      !Reflect.set(DISABLED_GRAIN, 'amount', 1) &&
      DISABLED_GRAIN.amount === 0,
  );
  assert.deepEqual(DISABLED_GRAIN, { mode: 'none', amount: 0, seed: 0 });
  assert.equal(readGrain('grain.ashfox', undefined, '/layers/0/grain'), DISABLED_GRAIN);
  assert.equal(
    readGrain('grain.ashfox', { mode: 'none', amount: 0, seed: 0 }, '/layers/0/grain'),
    DISABLED_GRAIN,
  );
  const seeded = readGrain('grain.ashfox', { mode: 'none', amount: 0, seed: 7 }, '/layers/0/grain');
  assert.deepEqual(seeded, { mode: 'none', amount: 0, seed: 7 });
  for (const [x, y] of [
    [0, 0],
    [17, 29],
    [63, 63],
  ] as const)
    assert.deepEqual([grainDelta(DISABLED_GRAIN, x, y), grainDelta(seeded, x, y)], [0, 0]);
  for (const bad of [
    { mode: 'noise', amount: 1, seed: 0 },
    { mode: 'none', amount: -1, seed: 0 },
    { mode: 'none', amount: 3, seed: 0 },
    { mode: 'none', axis: 'horizontal', amount: 0, seed: 0 },
    { mode: 'directional', amount: 1, seed: 0 },
  ]) {
    assert.throws(
      () => readGrain('grain.ashfox', bad, '/layers/0/grain'),
      (e: unknown) => e instanceof SpriteInputError && e.detail.code === 'sprite.contract',
    );
  }
  const grainSprite = (g: string) =>
    `ashfox 1\nsprite plate { export resource stone : material { ramp { mode = auto; base = #6a727c; preset = stone; } } export resource trim : material { ramp { mode = auto; base = #9aa4b0; preset = metal; } } profile = tile; canvas = (64px, 64px); fill base { material = stone; pattern solid {} ${g} } rect panel { at = (8px, 8px); size = (48px, 48px); material = trim; shade { form = flat; } ${g} } pattern overlay { material = stone; pattern stripe { axis = x; period = 8px; width = 2px; offset = 0px; } clip = occupied; alpha = 0.5; } }`;
  const [impP, expP, actP] = [
    parseSpriteSource(grainSprite(''), 'implicit.ashfox'),
    parseSpriteSource(grainSprite('grain none { amount = 0; seed = 0; }'), 'explicit.ashfox'),
    parseSpriteSource(grainSprite('grain soft { amount = 2; seed = 7; }'), 'active.ashfox'),
  ];
  for (const p of [impP, expP]) {
    const doc = readSpriteDocument(
      { masks: p.masks, materials: p.materials, item: p.item! },
      'g.ashfox',
    );
    assert.ok(
      doc.item.layers[0]!.op === 'fill' &&
        doc.item.layers[0]!.grain === DISABLED_GRAIN &&
        doc.item.layers[1]!.op === 'shape' &&
        doc.item.layers[1]!.grain === DISABLED_GRAIN,
    );
  }
  const [impB, expB, actB] = [impP, expP, actP].map((p, i) =>
    compileSpriteDocument(
      { masks: p.masks, materials: p.materials, item: p.item! },
      `g${i}.ashfox`,
    ),
  );
  assert.ok(impB!.ok && expB!.ok && actB!.ok);
  const [impProd, expProd, actProd] = [impB!.products[0]!, expB!.products[0]!, actB!.products[0]!];
  assert.equal(Buffer.compare(impProd.raster.rgba.copy(), expProd.raster.rgba.copy()), 0);
  assert.equal(
    Buffer.compare(impProd.stages.grain.rgba.copy(), impProd.stages.shade.rgba.copy()),
    0,
  );
  assert.notEqual(Buffer.compare(impProd.raster.rgba.copy(), actProd.raster.rgba.copy()), 0);
}

// 4. Streaming receipt hash allocation bounds & UTF-8 surrogate chunk hashing
{
  const join = Uint8Array.prototype.join,
    encode = TextEncoder.prototype.encode,
    encodeInto = TextEncoder.prototype.encodeInto;
  for (const size of [64, 128, 256]) {
    const parsed = parseSpriteSource(
      `ashfox 1\nsprite hashcheck { export resource ink : material { ramp { mode = auto; base = #097bda; preset = metal; } } profile = item; canvas = (${size}px, ${size}px); rect stamp { at = (2px, 3px); size = (${size - 4}px, ${size - 6}px); material = ink; shade { form = round; model = metal; light = top_left; contrast = 2; } } }`,
      'hashcheck.ashfox',
    );
    let maxJoined = 0,
      maxEncoded = 0,
      maxUtf8 = 0;
    const jMock = mock.method(
      Uint8Array.prototype,
      'join',
      function (this: Uint8Array, sep?: string) {
        const s = join.call(this, sep);
        maxJoined = Math.max(maxJoined, s.length);
        return s;
      },
    );
    const eMock = mock.method(
      TextEncoder.prototype,
      'encode',
      function (this: TextEncoder, v?: string) {
        const b = encode.call(this, v);
        maxEncoded = Math.max(maxEncoded, v?.length ?? 0);
        maxUtf8 = Math.max(maxUtf8, b.byteLength);
        return b;
      },
    );
    const eiMock = mock.method(
      TextEncoder.prototype,
      'encodeInto',
      function (this: TextEncoder, v: string, sc: Uint8Array) {
        maxEncoded = Math.max(maxEncoded, v.length);
        maxUtf8 = Math.max(maxUtf8, sc.buffer.byteLength);
        return encodeInto.call(this, v, sc);
      },
    );
    try {
      const r = compileSpriteDocument(
        { masks: parsed.masks, materials: parsed.materials, item: parsed.item },
        'hashcheck.ashfox',
      );
      assert.ok(r.ok);
      const prod = r.products[0]!;
      assert.equal(
        prod.receipt.productHash,
        refHash(
          JSON.stringify({
            height: size,
            kind: 'sprite',
            rgba: Array.from(prod.raster.rgba.copy()),
            width: size,
          }),
        ),
      );
      assert.ok(maxJoined <= 4096 && maxEncoded <= 4096 && maxUtf8 <= 4096);
    } finally {
      eiMock.mock.restore();
      eMock.mock.restore();
      jMock.mock.restore();
    }
  }
  const fragments = [
    `${'a'.repeat(1023)}🐦`,
    '\ud83d',
    '',
    '\udc26',
    '\ud800',
    '물'.repeat(1024),
    '\ud800',
  ];
  function* gen() {
    for (const f of fragments) {
      assert.equal(sha256Digest(f), refHash(f));
      yield f;
    }
  }
  assert.equal(sha256Utf8ChunksDigest(gen()), refHash(fragments.join('')));
}
console.log('spritesurface: continuous OKLab LUT, 64/128/256 SDF, and 64px module tile verified');
