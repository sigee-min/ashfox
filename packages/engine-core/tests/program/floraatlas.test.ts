import './cutout';
import { readEmbeddedSource } from '../../src/sdk/library';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import {
  compileDirectoryWorkspace,
  decodePngBytesRgba,
  evaluateSpriteQuality,
  formatSpriteGateFailure,
  virtualLibraryLogicalPath,
  type DirectoryFile,
} from '../../src';
import { resolveWorldFloraSprites } from '../../src/compiler/directory/worldFlora';
import { compileWorkspaceSprite } from '../../src/compiler/directory/spriteProducts';
import type { SpriteProduct } from '../../src/compiler/sprite/contract';
import { createCanonicalTextureRaster } from '../../src/textures/textureRecipe/raster';
import { encodeCanonicalPng } from '../../src/textures/textureRecipe/png';
import {
  standardFloraFiles,
  standardFloraSources,
  FLORA_CATALOG_PATH,
  standardFloraCellIds,
  type FloraCellId,
} from '../../src/project/directory/worldFlora';

const WORLD_FLORA_SOURCES = standardFloraSources();
const FLORA_CELL_IDS = standardFloraCellIds();
import { createSpriteWorkspaceCache } from '../../src/compiler/directory/cache';
import {
  FLORA_ATLAS_PX,
  FLORA_CELL_GUTTER_PX,
  FLORA_CELL_PX,
  FLORA_CELL_STRIDE_PX,
  buildFloraAtlasPng,
  floraCellUvRect,
} from '../../src/export/targets/gltf/world/worldFloraTex';
import { createFloraAtlasBuilder } from '../../src/export/targets/gltf/world/floraAtlas';

const atlasCols = 6;

type DecodedPng = NonNullable<ReturnType<typeof decodePngBytesRgba>>;

const decodePngRgba = (png: Uint8Array): DecodedPng => {
  const dec = decodePngBytesRgba(png);
  assert.ok(dec, 'valid PNG bytes');
  return dec;
};

const assertBytesEqual = (actual: Uint8Array, expected: Uint8Array, message: string): void => {
  if (Buffer.compare(actual, expected) === 0) return;
  const limit = Math.min(actual.length, expected.length);
  let firstDiff = 0;
  while (firstDiff < limit && actual[firstDiff] === expected[firstDiff]) firstDiff += 1;
  assert.fail(
    `${message} (actual=${actual.length}B, expected=${expected.length}B, firstDiff=${firstDiff})`,
  );
};

const verifyAtlasCoverage = (floraImg: DecodedPng): void => {
  assert.equal(floraImg.width, FLORA_ATLAS_PX);
  assert.equal(floraImg.height, FLORA_ATLAS_PX);
  assert.equal(floraImg.width, 512);
  let opaqueCount = 0;
  let bledBorderCount = 0;
  for (let i = 0; i < floraImg.rgba.length; i += 4) {
    const a = floraImg.rgba[i + 3]!;
    if (a >= 128) opaqueCount += 1;
    else if (
      a === 0 &&
      (floraImg.rgba[i]! > 0 || floraImg.rgba[i + 1]! > 0 || floraImg.rgba[i + 2]! > 0)
    ) {
      bledBorderCount += 1;
    }
  }
  assert.ok(
    opaqueCount > 2000 && bledBorderCount > 500,
    'flora atlas has native 64x64 SDF cutouts with color-bled gutters',
  );
};

// Substitute one loaded native file without mutating the checkout or the cached atlas.
const verifyNativeEdit = (defaultAtlas: Uint8Array): void => {
  const key = 'library/std/sprite/flora/short_grass.ashfox';
  const library = globalThis.ASHFOX_SDK_LIBRARY;
  assert.ok(library);
  const original = readEmbeddedSource(key);
  assert.equal(original, library[key]);
  const editedLibrary = { ...library };
  const compile = () => createFloraAtlasBuilder(compileWorkspaceSprite)().bytes;
  try {
    globalThis.ASHFOX_SDK_LIBRARY = editedLibrary;
    editedLibrary[key] = original.replace(/flora\.biome_leaf\b/g, 'flora.flower_stem');
    const edited = compile();
    assert.notEqual(Buffer.compare(edited, defaultAtlas), 0, 'native edit changes atlas pixels');
    assertBytesEqual(compile(), edited, 'recompiling the edit is deterministic');
    editedLibrary[key] = '';
    assert.throws(compile, /Failed to compile flora sprite .*short_grass/);
    delete editedLibrary[key];
    assert.throws(compile, /Missing SDK library file .*short_grass/);
  } finally {
    globalThis.ASHFOX_SDK_LIBRARY = library;
  }
  assertBytesEqual(compile(), defaultAtlas, 'restoring native text restores the atlas');
};

// Cover every cell with independently authored overrides, keyed by the engine cell contract.
const floraFiles: DirectoryFile[] = FLORA_CELL_IDS.map((id, index) => ({
  path: `assets/sprites/flora/${id}.ashfox`,
  source: `ashfox 1
sprite ${id} {
  import "std/sprite/tile/flora" as flora;
  profile = item;
  canvas = (64px, 64px);
  ellipse crown { at = (32px, 25px); rx = 19px; ry = 18px; material = flora.biome_leaf; shade { form = round; light = top_left; contrast = 2; } }
  ellipse glint { at = (${20 + index}px, 21px); rx = 5px; ry = 8px; material = flora.biome_leaf_tip; shade { form = flat; } }
  rect stem { at = (29px, 36px); size = (6px, 23px); material = flora.reed_stem; shade { form = flat; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}`,
}));

const compileSprites = (
  files: readonly DirectoryFile[],
): ReadonlyMap<FloraCellId, SpriteProduct> => {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const floraStdPath = virtualLibraryLogicalPath('std/sprite/tile/flora');
  const spriteFiles = new Map<string, DirectoryFile>([
    [
      floraStdPath,
      {
        path: floraStdPath,
        source: fs.readFileSync(path.join(repoRoot, 'packages', floraStdPath), 'utf8'),
      },
    ],
  ]);
  for (const file of files) spriteFiles.set(file.path, file);
  const cache = createSpriteWorkspaceCache();
  const compiledFlora = new Map<FloraCellId, SpriteProduct>();
  for (const id of FLORA_CELL_IDS) {
    const { result } = compileWorkspaceSprite(
      spriteFiles,
      `assets/sprites/flora/${id}.ashfox`,
      cache,
    );
    assert.equal(result.ok, true, `native flora sprite ${id} must compile cleanly`);
    const product = result.products[0]!;
    assert.equal(product.raster.width, FLORA_CELL_PX, `${id} width is 64px`);
    assert.equal(product.raster.height, FLORA_CELL_PX, `${id} height is 64px`);
    compiledFlora.set(id, product);
  }
  return compiledFlora;
};

const verifyCustomSprites = (defaultAtlas: Uint8Array): ReadonlyMap<FloraCellId, SpriteProduct> => {
  const compiledFlora = compileSprites(floraFiles);
  const atlasFromFilesA = buildFloraAtlasPng(compiledFlora).bytes;
  const atlasFromFilesB = buildFloraAtlasPng(compiledFlora).bytes;
  assertBytesEqual(
    atlasFromFilesA,
    atlasFromFilesB,
    'flora atlas is byte-identical across compiles',
  );
  assert.notDeepEqual(atlasFromFilesA, defaultAtlas);
  return compiledFlora;
};

const verifyWorkspaceFloraCompileParity = (
  expectedFlora: ReadonlyMap<FloraCellId, SpriteProduct>,
): void => {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const floraEntries = FLORA_CELL_IDS.map((name) => ({ name, path: `flora/${name}.ashfox` }));
  const floraExports = floraEntries.map(({ name }) => ({
    name,
    entry: { packageName: 'sprites', entryName: name },
    format: 'png',
    directory: 'dist/' + name,
  }));
  const sliceConfig = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'flora_probe',
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    packages: [
      {
        name: 'sprites',
        root: 'assets/sprites',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: floraEntries,
          modules: [],
          dependencies: [],
        },
      },
    ],
    exports: floraExports,
  });
  const stdPath = virtualLibraryLogicalPath('std/sprite/tile/flora');
  const stdLibs = new Map([
    ['std/sprite/tile/flora', fs.readFileSync(path.join(repoRoot, 'packages', stdPath), 'utf8')],
  ]);
  const compiled = compileDirectoryWorkspace(sliceConfig, floraFiles, stdLibs);
  assert.equal(
    compiled.ok,
    true,
    compiled.ok ? '' : `flora probe failed: ${JSON.stringify(compiled.diagnostics)}`,
  );
  const productsByName = new Map(
    compiled.products
      .filter((p) => p.kind === 'sprite' && p.entry.packageName === 'sprites')
      .map((p) => [p.entry.entryName, p]),
  );
  assert.equal(productsByName.size, FLORA_CELL_IDS.length);
  for (const id of FLORA_CELL_IDS) {
    const product = productsByName.get(id);
    assert.ok(product && product.kind === 'sprite', `workspace compiled flora sprite ${id}`);
    const audit = evaluateSpriteQuality(product.sprite);
    assert.equal(audit.passed, true, formatSpriteGateFailure(id, audit));
    assertBytesEqual(
      product.sprite.raster.rgba.copy(),
      expectedFlora.get(id)!.raster.rgba.copy(),
      `workspace target ${id} raster matches atlas input raster`,
    );
  }
};

// Verify retired sprites are absent and every cell is packed 1:1 with 8px gutter bleed.
const verifyCellPacking = (floraImg: DecodedPng): void => {
  for (const retired of [
    'fallen_log',
    'mossy_boulder',
    'wildflower_warm',
    'wildflower_cool',
    'tall_lupine',
  ]) {
    assert.equal(
      (FLORA_CELL_IDS as readonly string[]).includes(retired),
      false,
      `retired flora cell ${retired} must stay absent`,
    );
  }
  const expectedUvSpan = FLORA_CELL_PX / FLORA_ATLAS_PX;
  for (let idx = 0; idx < FLORA_CELL_IDS.length; idx += 1) {
    const id = FLORA_CELL_IDS[idx]!;
    const slotX = (idx % atlasCols) * FLORA_CELL_STRIDE_PX;
    const slotY = Math.floor(idx / atlasCols) * FLORA_CELL_STRIDE_PX;
    let cellOpaque = 0;
    let bottomOpaque = 0;
    let gutterBled = 0;
    for (let dy = 0; dy < FLORA_CELL_STRIDE_PX; dy += 1) {
      for (let dx = 0; dx < FLORA_CELL_STRIDE_PX; dx += 1) {
        const off = ((slotY + dy) * FLORA_ATLAS_PX + (slotX + dx)) * 4;
        const a = floraImg.rgba[off + 3]!;
        const inInner =
          dx >= FLORA_CELL_GUTTER_PX &&
          dx < FLORA_CELL_GUTTER_PX + FLORA_CELL_PX &&
          dy >= FLORA_CELL_GUTTER_PX &&
          dy < FLORA_CELL_GUTTER_PX + FLORA_CELL_PX;
        if (inInner) {
          if (a >= 128) {
            cellOpaque += 1;
            if (dy === FLORA_CELL_GUTTER_PX + FLORA_CELL_PX - 1) bottomOpaque += 1;
          }
        } else if (
          a === 0 &&
          (floraImg.rgba[off]! > 0 || floraImg.rgba[off + 1]! > 0 || floraImg.rgba[off + 2]! > 0)
        ) {
          gutterBled += 1;
        }
      }
    }
    assert.ok(cellOpaque > 100, `${id} has non-empty alpha coverage (${cellOpaque})`);
    assert.ok(gutterBled > 0, `${id} has RGB-bled 8px gutter pixels (${gutterBled})`);
    if (!id.startsWith('flowerbed_')) {
      assert.ok(bottomOpaque > 0, `${id} must be grounded on bottom row 63`);
    }
    const [u0, v0, u1, v1] = floraCellUvRect(id);
    assert.ok(Math.abs(u1 - u0 - expectedUvSpan) < 0.002, `${id} uniform U span`);
    assert.ok(Math.abs(v1 - v0 - expectedUvSpan) < 0.002, `${id} uniform V span`);
  }
};

const packWithoutRasterCopies = (sprites: ReadonlyMap<FloraCellId, SpriteProduct>): Uint8Array => {
  const Bytes = Uint8Array;
  const set = Bytes.prototype.set;
  const copies = { sprite: 0, cell: 0, atlas: 0 };
  const record = (length: number): void => {
    if (length === FLORA_CELL_PX ** 2 * 4) copies.sprite++;
    if (length === FLORA_CELL_STRIDE_PX ** 2 * 4) copies.cell++;
    if (length === FLORA_ATLAS_PX ** 2 * 4) copies.atlas++;
  };
  try {
    globalThis.Uint8Array = new Proxy(Bytes, {
      construct(target, args) {
        if (args[0] instanceof Bytes) record(args[0].length);
        return Reflect.construct(target, args);
      },
    });
    Bytes.prototype.set = function (source, offset) {
      record(source.length);
      set.call(this, source, offset);
    };
    const atlas = buildFloraAtlasPng(sprites);
    assert.equal(atlas.ownership, 'disposable');
    assert.deepEqual(copies, { sprite: 0, cell: 0, atlas: 0 });
    return atlas.bytes;
  } finally {
    Bytes.prototype.set = set;
    globalThis.Uint8Array = Bytes;
  }
};

const verifyCustomPacking = (base: SpriteProduct, defaults: DecodedPng): void => {
  const id = FLORA_CELL_IDS[0]!;
  const source = new Uint8Array(FLORA_CELL_PX ** 2 * 4);
  source.set([17, 31, 93, 127]);
  source.set([211, 51, 12, 255], source.length - 4);
  const raster = createCanonicalTextureRaster(FLORA_CELL_PX, FLORA_CELL_PX, source);
  const sprites = new Map([[id, { ...base, raster }]]);
  // Each corner owns its nearest half of the slot, without spreading alpha.
  const expected = new Uint8Array(defaults.rgba);
  for (let y = 0; y < 80; y++) {
    for (let x = 0; x < 80; x++) {
      const off = (y * defaults.width + x) * 4;
      expected.fill(0, off, off + 4);
      if (x + y <= 79) expected.set([17, 31, 93, x === 8 && y === 8 ? 127 : 0], off);
      else expected.set([211, 51, 12, x === 71 && y === 71 ? 255 : 0], off);
    }
  }
  const png = encodeCanonicalPng(
    createCanonicalTextureRaster(defaults.width, defaults.height, expected),
  );
  for (let pass = 0; pass < 2; pass++) {
    const actual = packWithoutRasterCopies(sprites);
    assertBytesEqual(actual, png, 'custom PNG byte parity');
    assertBytesEqual(
      decodePngRgba(actual).rgba,
      expected,
      'corner bleed, alpha and adjacent slots',
    );
    assertBytesEqual(raster.rgba.copy(), source, 'source pixels remain immutable');
  }
  const invalid = { ...base, raster: { ...raster, width: 63 } };
  assert.throws(() => buildFloraAtlasPng(new Map([[id, invalid]])), /must be 64x64, got 63x64/);
};

const verifyRegistration = (): void => {
  const path = 'assets/sprites/flora/frond.ashfox';
  const sprite = {
    path,
    source: `ashfox 1
sprite frond {
 profile = item;
 canvas = (64px,64px);
 export resource jade : material { ramp { mode = auto; base = #509a44; preset = organic; } }
 circle stem { at = (32px, 32px); radius = 12px; material = jade; shade { form = round; light = top_left; contrast = 2; } }
}`,
  };
  const files = new Map([[path, sprite]]);
  assert.equal(resolveWorldFloraSprites(files).floraSprites.size, 0);
  const register = (body: string) => {
    files.set(FLORA_CATALOG_PATH, {
      path: FLORA_CATALOG_PATH,
      source: `ashfox 1\nmodule catalog { ${body} }`,
    });
    return resolveWorldFloraSprites(files);
  };
  const declaration = 'import "./frond.ashfox" as quartz_sedge;';
  assert.deepEqual([...register(declaration).floraSprites.keys()], ['quartz_sedge']);
  assert.throws(
    () => register(declaration.replace('quartz_sedge', FLORA_CELL_IDS[0]!)),
    /Duplicate flora cell/,
  );
  assert.throws(() => register(declaration.replace('frond', 'absent')), /Unresolved flora sprite/);
  assert.throws(() => register(declaration + declaration));
};

const verifyProjectSlots = (base: SpriteProduct, second: SpriteProduct): void => {
  const project = new Map([
    ['quartz_sedge', base],
    ['amber_moss', second],
  ]);
  const image = decodePngRgba(buildFloraAtlasPng(project).bytes);
  let slot = FLORA_CELL_IDS.length;
  for (const sprite of project.values()) {
    const x = (slot % atlasCols) * FLORA_CELL_STRIDE_PX + FLORA_CELL_GUTTER_PX;
    const y = Math.floor(slot / atlasCols) * FLORA_CELL_STRIDE_PX + FLORA_CELL_GUTTER_PX;
    slot++;
    for (let row = 0; row < FLORA_CELL_PX; row++) {
      const offset = ((y + row) * image.width + x) * 4;
      for (let col = 0; col < FLORA_CELL_PX; col++) {
        const pixel = (row * FLORA_CELL_PX + col) * 4;
        assert.equal(image.rgba[offset + col * 4 + 3], sprite.raster.rgba.at(pixel + 3));
      }
    }
  }
  const overflow = new Map(
    Array.from({ length: 37 - FLORA_CELL_IDS.length }, (_, i) => [`extra_${i}`, base] as const),
  );
  assert.throws(() => buildFloraAtlasPng(overflow), /at most 36 cells/);
};

const verifyEmbeddedFlora = (): void => {
  const { loadEmbeddedLibraryBundle } = require('../../../../scripts/shared/sdkLibrary');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-flora-'));
  const catalogPath = 'library/std/sprite/flora/catalog.ashfox';
  const modulePath = 'library/std/sprite/tile/flora.ashfox';
  const sprites = FLORA_CELL_IDS.map((id) => `library/std/sprite/flora/${id}.ashfox`);
  const draft = 'library/std/sprite/flora/drafts/unused.ashfox';
  const catalogSource =
    'ashfox 1\nmodule catalog {\n' +
    FLORA_CELL_IDS.map((id) => `  import "std/sprite/flora/${id}" as ${id};`).join('\n') +
    '\n}\n';
  try {
    const packages = path.join(root, 'packages');
    fs.mkdirSync(path.dirname(path.join(packages, modulePath)), { recursive: true });
    fs.writeFileSync(path.join(packages, modulePath), modulePath);
    fs.mkdirSync(path.dirname(path.join(packages, draft)), { recursive: true });
    fs.writeFileSync(path.join(packages, catalogPath), catalogSource);
    for (const id of FLORA_CELL_IDS) {
      fs.writeFileSync(
        path.join(packages, `library/std/sprite/flora/${id}.ashfox`),
        `import "std/sprite/tile/flora" as flora;\n// ${id}`,
      );
    }
    fs.writeFileSync(path.join(packages, draft), draft);
    // The fixture has no SDK tree, so no directory needs enumeration.
    const listing = mock.method(fs, 'readdirSync');
    try {
      const bundle = loadEmbeddedLibraryBundle(root);
      assert.equal(listing.mock.callCount(), 0);
      assert.equal(Object.hasOwn(bundle, draft), false);
      assert.deepEqual(Object.keys(bundle).sort(), [catalogPath, modulePath, ...sprites].sort());
      assert.equal(bundle[catalogPath], catalogSource);
      assert.equal(bundle[modulePath], modulePath);
    } finally {
      listing.mock.restore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

verifyEmbeddedFlora();
assert.equal(
  fs.existsSync(path.resolve(__dirname, '../../assets/sprites/flora')),
  false,
  'legacy engine-core/assets/sprites/flora directory must stay deleted',
);
assert.equal(
  fs.existsSync(path.resolve(__dirname, '../../../library/sdk/spec/worldFlora.json')),
  false,
  'legacy sdk/spec/worldFlora.json must stay deleted',
);
const defaultAtlas = buildFloraAtlasPng().bytes;
const floraImg = decodePngRgba(defaultAtlas);
verifyAtlasCoverage(floraImg);
const defaults = resolveWorldFloraSprites(standardFloraFiles(readEmbeddedSource)).floraSprites;
assert.deepEqual([...defaults.keys()], FLORA_CELL_IDS);
assert.equal(FLORA_CELL_IDS.length, 22);
assertBytesEqual(buildFloraAtlasPng(defaults).bytes, defaultAtlas, 'default atlas roundtrip');
const nativeFiles = FLORA_CELL_IDS.map((id) => {
  const stdFile = path.resolve(__dirname, `../../../library/std/sprite/flora/${id}.ashfox`);
  return { path: `assets/sprites/flora/${id}.ashfox`, source: fs.readFileSync(stdFile, 'utf8') };
});
assertBytesEqual(
  buildFloraAtlasPng(compileSprites(nativeFiles)).bytes,
  defaultAtlas,
  'native atlas parity',
);
verifyNativeEdit(defaultAtlas);
const compiledFlora = verifyCustomSprites(defaultAtlas);
verifyWorkspaceFloraCompileParity(compiledFlora);
verifyCellPacking(floraImg);
verifyRegistration();
verifyProjectSlots(compiledFlora.get(FLORA_CELL_IDS[0]!)!, compiledFlora.get(FLORA_CELL_IDS[1]!)!);
verifyCustomPacking(compiledFlora.get(FLORA_CELL_IDS[0]!)!, floraImg);

const first = FLORA_CELL_IDS[0]!;
const second = FLORA_CELL_IDS[1]!;
const partial = new Map([...compiledFlora].reverse());
partial.delete(second);
// Replacing a key and appending a project cell leaves a standard slot missing at size 22.
const duplicate = new Map([
  ...partial,
  [first, compiledFlora.get(second)!] as const,
  ['extra', compiledFlora.get(first)!] as const,
]);
for (const [overrides, missing] of [
  [new Map<FloraCellId, SpriteProduct>(), WORLD_FLORA_SOURCES],
  [partial, [WORLD_FLORA_SOURCES[1]!]],
  [compiledFlora, []],
  [duplicate, [WORLD_FLORA_SOURCES[1]!]],
] as const) {
  const compile = mock.fn(compileWorkspaceSprite);
  const build = createFloraAtlasBuilder(compile);
  const expected = buildFloraAtlasPng(new Map([...defaults, ...overrides])).bytes;
  for (const pass of ['cold', 'warm']) {
    const atlas = build(overrides);
    assert.equal(atlas.ownership, overrides.size ? 'disposable' : 'retained');
    assertBytesEqual(atlas.bytes, expected, pass + ' default merge parity');
    const calls = compile.mock.calls;
    assert.deepEqual(
      calls.map((call) => call.arguments[1]),
      missing.map((cell) => cell.stdPath),
    );
    for (const call of calls) {
      assert.equal(call.arguments[2], calls[0]!.arguments[2]);
      assert.ok(call.arguments[2].spriteUnits);
      assert.equal(call.arguments[2].spriteUnits, calls[0]!.arguments[2].spriteUnits);
    }
  }
}
console.log('floraatlas: deterministic native 64x64 flora atlas packing and gutters verified');
