import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileDirectoryWorkspace,
  decodePngBytesRgba,
  evaluateSpriteQuality,
  formatSpriteGateFailure,
  readDirectoryWorkspace,
  virtualLibraryLogicalPath,
  type DirectoryFile,
} from '../../src';
import { compileDirectorySprite } from '../../src/compiler/directory/sprite';
import type { SpriteProduct } from '../../src/compiler/sprite/contract';
import type { FloraCellId } from '../../src/compiler/world/flora/contract';
import { createCanonicalTextureRaster } from '../../src/textures/textureRecipe/raster';
import { encodeCanonicalPng } from '../../src/textures/textureRecipe/png';
import type { SpriteSourceUnit } from '../../src/project/sprite/source';
import {
  FLORA_ATLAS_PX,
  FLORA_CELL_GUTTER_PX,
  FLORA_CELL_IDS,
  FLORA_CELL_PX,
  FLORA_CELL_STRIDE_PX,
  buildFloraAtlasPng,
  floraCellUvRect,
} from '../../src/export/targets/gltf/world/worldFloraTex';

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

// Compile all 22 native 64x64 .ashfox flora sprites from showcase/ + std/sprite/tile/flora
// and verify byte-identical determinism against the default compiled atlas.
const verifyShowcaseSpritesMatchDefaults = (
  defaultAtlas: Uint8Array,
): ReadonlyMap<FloraCellId, SpriteProduct> => {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const floraStdPath = virtualLibraryLogicalPath('std/sprite/tile/flora');
  const spriteFiles = new Map<string, DirectoryFile>([
    [
      floraStdPath,
      {
        path: floraStdPath,
        source: fs.readFileSync(path.join(repoRoot, floraStdPath), 'utf8'),
      },
    ],
  ]);
  for (const id of FLORA_CELL_IDS) {
    const logical = `assets/sprites/flora/${id}.ashfox`;
    spriteFiles.set(logical, {
      path: logical,
      source: fs.readFileSync(path.join(repoRoot, 'showcase', logical), 'utf8'),
    });
  }
  const parsedFlora = new Map<string, SpriteSourceUnit>();
  const compiledFlora = new Map<FloraCellId, SpriteProduct>();
  for (const id of FLORA_CELL_IDS) {
    const { result } = compileDirectorySprite(
      spriteFiles,
      `assets/sprites/flora/${id}.ashfox`,
      parsedFlora,
    );
    assert.equal(result.ok, true, `native flora sprite ${id} must compile cleanly`);
    const product = result.products[0]!;
    assert.equal(product.raster.width, FLORA_CELL_PX, `${id} width is 64px`);
    assert.equal(product.raster.height, FLORA_CELL_PX, `${id} height is 64px`);
    compiledFlora.set(id, product);
  }
  const atlasFromFilesA = buildFloraAtlasPng(compiledFlora).bytes;
  const atlasFromFilesB = buildFloraAtlasPng(compiledFlora).bytes;
  assertBytesEqual(
    atlasFromFilesA,
    atlasFromFilesB,
    'flora atlas is byte-identical across compiles',
  );
  assertBytesEqual(
    atlasFromFilesA,
    defaultAtlas,
    'showcase flora sprites match default compiled flora_base.png byte-for-byte',
  );
  return compiledFlora;
};

// Verify showcase/.ashfoxworkspace registers all 22 flora sprites as `sprites` targets
// with no duplicates or orphans and builds byte-identical 64x64 rasters.
const verifyShowcaseWorkspaceTargets = (
  expectedFlora: ReadonlyMap<FloraCellId, SpriteProduct>,
): void => {
  const repoRoot = path.resolve(__dirname, '../../../..');
  const showcaseDir = path.join(repoRoot, 'showcase');
  const floraDir = path.join(showcaseDir, 'assets', 'sprites', 'flora');
  const diskIds = fs
    .readdirSync(floraDir)
    .filter((f) => f.endsWith('.ashfox'))
    .map((f) => f.slice(0, -'.ashfox'.length))
    .sort();
  assert.deepEqual(diskIds, [...FLORA_CELL_IDS].sort(), 'flora files on disk match FLORA_CELL_IDS');

  const config = readDirectoryWorkspace(
    fs.readFileSync(path.join(showcaseDir, '.ashfoxworkspace'), 'utf8'),
  );
  const spritesPkg = config.packages.find((p) => p.name === 'sprites');
  assert.ok(spritesPkg, 'showcase workspace declares sprites package');
  const floraEntries = spritesPkg.manifest.entries.filter((e) => e.path.startsWith('flora/'));
  assert.equal(
    floraEntries.length,
    FLORA_CELL_IDS.length,
    'no duplicate or orphaned flora entries',
  );
  const floraEntryByName = new Map(floraEntries.map((e) => [e.name, e]));
  for (const id of FLORA_CELL_IDS) {
    assert.equal(floraEntryByName.get(id)?.path, `flora/${id}.ashfox`, `${id} manifest entry path`);
  }

  const floraExports = config.exports.filter(
    (t) => t.entry.packageName === 'sprites' && floraEntryByName.has(t.entry.entryName),
  );
  assert.equal(
    floraExports.length,
    FLORA_CELL_IDS.length,
    'no duplicate or orphaned flora targets',
  );
  for (const id of FLORA_CELL_IDS) {
    const matches = config.exports.filter(
      (t) => t.entry.packageName === 'sprites' && t.entry.entryName === id,
    );
    assert.equal(matches.length, 1, `flora sprite ${id} must have exactly one sprites target`);
    const target = matches[0]!;
    assert.equal(target.name, id, `${id} target name`);
    assert.equal(target.format, 'png', `${id} target format`);
    assert.equal(target.directory, `dist/sprites/${id}`, `${id} target directory`);
  }

  verifyWorkspaceFloraCompileParity(
    repoRoot,
    showcaseDir,
    config,
    spritesPkg.root,
    floraEntries,
    floraExports,
    expectedFlora,
  );
};

const verifyWorkspaceFloraCompileParity = (
  repoRoot: string,
  showcaseDir: string,
  config: ReturnType<typeof readDirectoryWorkspace>,
  spritesRoot: string,
  floraEntries: readonly { readonly name: string; readonly path: string }[],
  floraExports: readonly {
    readonly name: string;
    readonly entry: { readonly packageName: string; readonly entryName: string };
    readonly format: string;
    readonly directory: string;
  }[],
  expectedFlora: ReadonlyMap<FloraCellId, SpriteProduct>,
): void => {
  const sliceConfig = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'ashfox_showcase_flora_slice',
    include: config.include,
    ignore: config.ignore,
    build: config.build,
    packages: [
      {
        name: 'sprites',
        root: spritesRoot,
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
  const floraFiles: DirectoryFile[] = FLORA_CELL_IDS.map((id) => {
    const logical = `assets/sprites/flora/${id}.ashfox`;
    return { path: logical, source: fs.readFileSync(path.join(showcaseDir, logical), 'utf8') };
  });
  const stdPath = virtualLibraryLogicalPath('std/sprite/tile/flora');
  const stdLibs = new Map([
    ['std/sprite/tile/flora', fs.readFileSync(path.join(repoRoot, stdPath), 'utf8')],
  ]);
  const compiled = compileDirectoryWorkspace(sliceConfig, floraFiles, stdLibs);
  assert.equal(
    compiled.ok,
    true,
    compiled.ok
      ? ''
      : `showcase flora workspace slice failed: ${JSON.stringify(compiled.diagnostics)}`,
  );
  const productsByName = new Map(
    compiled.products
      .filter((p) => p.kind === 'sprite' && p.entry.packageName === 'sprites')
      .map((p) => [p.entry.entryName, p]),
  );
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
  const atlasCols = 6;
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
  // Each corner reaches exactly eight pixels in every direction, without spreading alpha.
  const expected = new Uint8Array(defaults.rgba);
  for (let y = 0; y < 80; y++) {
    for (let x = 0; x < 80; x++) {
      const off = (y * defaults.width + x) * 4;
      expected.fill(0, off, off + 4);
      if (x <= 16 && y <= 16) expected.set([17, 31, 93, x === 8 && y === 8 ? 127 : 0], off);
      if (x >= 63 && y >= 63) expected.set([211, 51, 12, x === 71 && y === 71 ? 255 : 0], off);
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

const defaultAtlas = buildFloraAtlasPng().bytes;
const floraImg = decodePngRgba(defaultAtlas);
verifyAtlasCoverage(floraImg);
const compiledFlora = verifyShowcaseSpritesMatchDefaults(defaultAtlas);
verifyShowcaseWorkspaceTargets(compiledFlora);
verifyCellPacking(floraImg);
verifyCustomPacking(compiledFlora.get(FLORA_CELL_IDS[0]!)!, floraImg);
console.log('floraatlas: deterministic native 64x64 flora atlas packing and gutters verified');
