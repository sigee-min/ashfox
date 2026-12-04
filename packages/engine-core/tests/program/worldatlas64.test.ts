import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeVirtualModule, virtualLibraryLogicalPath, type DirectoryFile } from '../../src';
import { compileExportedModuleTile } from '../../src/compiler/directory/sprite';
import { WORLD_STD_TILE_SOURCES } from '../../src/export/targets/gltf/world/stdTileSources';
import { decodePngBytesRgba, type DecodedPngRgba } from '../../src/audit/raster/pngDecode';
import {
  ATLAS_SLOT_ALBEDO,
  ATLAS_SLOT_COUNT,
  ATLAS_TILE_ORIENTABLE,
  ATLAS_TILE_UV_RECTS,
  TERRAIN_ATLAS_SPEC,
  TERRAIN_ATLAS_TILES,
  atlasTileUvRect,
  atlasVariantSlot,
  buildTerrainPbrAtlas,
  sampleAtlasTexel,
  writeTileNormalTexel,
} from '../../src/export/targets/gltf/world/worldAtlas';
import {
  TERRAIN_TILE_PX,
  terrainAtlasSpec,
  type TerrainTilePx,
} from '../../src/export/targets/gltf/world/worldAtlasSpec';
import {
  blockOrientation,
  blockPaletteUnit,
  blockVariant,
  worldBlockHash,
} from '../../src/export/targets/gltf/world/worldBlockHash';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const TILE_MODULES = ['earth', 'stone', 'foliage', 'wood', 'platform', 'urban'] as const;

const files = new Map<string, DirectoryFile>();
for (const mod of TILE_MODULES) {
  const spec = `std/sprite/tile/${mod}`;
  const logicalPath = virtualLibraryLogicalPath(spec);
  const source = fs.readFileSync(path.join(REPO_ROOT, logicalPath), 'utf8');
  files.set(logicalPath, { path: logicalPath, source });
}

for (const [logicalPath, embedded] of Object.entries(WORLD_STD_TILE_SOURCES)) {
  assert.equal(
    embedded,
    files.get(logicalPath)?.source,
    `Run node scripts/build/syncWorldTiles.js to sync ${logicalPath}`,
  );
}

for (const mod of TILE_MODULES) {
  const spec = `std/sprite/tile/${mod}`;
  const file = files.get(virtualLibraryLogicalPath(spec))!;
  const desc = describeVirtualModule(spec, file.source);
  const tiles = desc.exports.filter((e) => e.kind === 'tile');
  assert.ok(tiles.length >= 1, `Expected 64x64 exported tiles in ${spec}`);
  for (const exp of tiles) {
    const compiled = compileExportedModuleTile(files, desc.logicalPath, exp.name);
    assert.equal(compiled.product.raster.width, 64, `${spec}#${exp.name} width`);
    assert.equal(compiled.product.raster.height, 64, `${spec}#${exp.name} height`);
  }
}

const atlas = buildTerrainPbrAtlas();
assert.ok(atlas.baseColorPng.byteLength > 2048);
assert.ok(atlas.normalPng.byteLength > 2048);
assert.ok(atlas.metallicRoughnessPng.byteLength > 1024);
assert.equal(TERRAIN_ATLAS_TILES.includes('dirt'), true);
assert.equal(TERRAIN_ATLAS_TILES.includes('dirt_path'), true);

const topGrass = sampleAtlasTexel('grass_lip', 0.5, 0.05).rgb;
const botSoil = sampleAtlasTexel('grass_lip', 0.5, 0.72).rgb;
assert.ok(topGrass[1] > topGrass[0], 'grass_lip top should be lush green');
assert.ok(botSoil[0] > botSoil[2], 'grass_lip bottom should be warm textured earth');

// Tiles are periodic: each UV rect must cover all tile texels (an inset crops the wrap and draws a
// seam at every tile boundary); the atlas keeps a wrapped gutter around each tile instead.
const SPEC = TERRAIN_ATLAS_SPEC;
for (const tile of TERRAIN_ATLAS_TILES) {
  const [u0, v0, u1, v1] = atlasTileUvRect(tile);
  assert.ok(Math.abs((u1 - u0) * SPEC.width - SPEC.tilePx) < 1e-9, `${tile} rect width`);
  assert.ok(Math.abs((v1 - v0) * SPEC.height - SPEC.tilePx) < 1e-9, `${tile} rect height`);
}
assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf('grass_top')], 1);
assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf('bridge_timber')], 0);
assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf('grass_lip')], 0);
assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf('terracotta')], 0);

/*
 * G7 atlas structure. The tile pixel size is the one input: slot, gutter and power-of-two sheet
 * derive from it for every supported block resolution.
 */
assert.equal(SPEC.tilePx, TERRAIN_TILE_PX);
const isPow2 = (v: number): boolean => v > 0 && (v & (v - 1)) === 0;
for (const px of [16, 32, 64] as TerrainTilePx[]) {
  const spec = terrainAtlasSpec(px, ATLAS_SLOT_COUNT);
  assert.equal(spec.slotPx, px * 2, `${px}px slot`);
  assert.equal(spec.gutterPx, px / 2, `${px}px gutter`);
  assert.ok(
    isPow2(spec.width) && isPow2(spec.height),
    `${px}px atlas ${spec.width}x${spec.height}`,
  );
  assert.ok(spec.cols * spec.rows >= ATLAS_SLOT_COUNT, `${px}px atlas holds every slot`);
  assert.ok(spec.cols * spec.rows < ATLAS_SLOT_COUNT * 2, `${px}px atlas is the smallest POT grid`);
}
assert.deepEqual([SPEC.width, SPEC.height], [1024, 1024]);

const decoded = (png: Uint8Array): DecodedPngRgba => {
  const img = decodePngBytesRgba(png);
  assert.ok(img, 'atlas PNG decodes');
  assert.deepEqual([img.width, img.height], [SPEC.width, SPEC.height]);
  return img;
};
const images = {
  base: decoded(atlas.baseColorPng),
  mr: decoded(atlas.metallicRoughnessPng),
  normal: decoded(atlas.normalPng),
};

/** Tile texels of a slot's inner rect, row-major RGBA, cyclically shifted by (dx, dy). */
const innerTile = (img: DecodedPngRgba, slot: number, dx = 0, dy = 0): Uint8Array => {
  const T = SPEC.tilePx;
  const x0 = Math.round(ATLAS_TILE_UV_RECTS[slot * 4]! * img.width);
  const y0 = Math.round(ATLAS_TILE_UV_RECTS[slot * 4 + 1]! * img.height);
  const out = new Uint8Array(T * T * 4);
  for (let y = 0; y < T; y += 1) {
    for (let x = 0; x < T; x += 1) {
      const src = ((y0 + ((y + dy) % T)) * img.width + x0 + ((x + dx) % T)) * 4;
      out.set(img.rgba.subarray(src, src + 4), (y * T + x) * 4);
    }
  }
  return out;
};
const digest16 = (bytes: Uint8Array): string =>
  crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);

// Tile content lock: base, metallic-roughness and normal texels of every albedo slot equal the
// S1 atlas byte for byte. A layout change keeps these; any tile retune must update them on purpose.
const ALBEDO_TEXEL_DIGESTS = [
  '5c5773c644bb7c63 1168139864d4f2a6 475a9dbd9420cb02',
  '6a1d1cf493351cfc 9f45363389222e56 3098f70532bf744a',
  '87d64a4bf429354d dec2ab43a2393576 6490397063e8a22f',
  '55011596f71cb046 ea875b8a2ea9b83a 6436e90f30f7b9a6',
  '999dbf019a7c005e 1ae29c944685ac20 7114e81bf97c9349',
  'c0403ee1b1b32717 ba4c1d8dc10e068a 5fc2f1b9f2e58d97',
  '708eb5e7ba219a1f e0b48eb51e28b2c7 b48331a29aa36c1c',
  '668685a55d68b2e4 1e2ca85a8f435d2a b50b00a391d6238b',
  '82cf5fbbb2055bcf 1330bbb2a86e6871 90c0aacc442b7225',
  'bcfca17eef498ad8 43cb0c5fcd9bac71 4cff08f00bac0f93',
  'b798402e46835c2d 46629e88f524a0e6 79185f9729baea8b',
  '182f4f463148b986 d7b32db162699f52 90769c0934985d6f',
  '14bd8cf5b6cf1824 ba5bba675e05fc0e 626d9f09ac9a5934',
  'a27ee2798ff10db9 76dd79db10b883b1 7f0ce9d1f4c7ecb3',
  '1e0a71d8b203aa3c b6daeaf7863d3905 19b2cdb1f4da8c06',
  '12d7d258942e0e41 a108d88eb758b38a 2ed4b53f57a92ef8',
  'fd3790d777db83cb 196d555d5cf4351f b24d9ae331bdd5fa',
  '214c7d747b51b1c0 76de6065c949741e b72e55606b9699c7',
  '41b85c086414d019 1168139864d4f2a6 475a9dbd9420cb02',
];
const slotDigest = (slot: number, dx = 0, dy = 0): string =>
  [images.base, images.mr, images.normal]
    .map((im) => digest16(innerTile(im, slot, dx, dy)))
    .join(' ');
for (let slot = 0; slot < ALBEDO_TEXEL_DIGESTS.length; slot += 1) {
  assert.equal(ATLAS_SLOT_ALBEDO[slot], slot, `slot ${slot} is its own albedo slot`);
  assert.equal(slotDigest(slot), ALBEDO_TEXEL_DIGESTS[slot], `slot ${slot} tile texels changed`);
}
// Variant slots carry no new content: each is its albedo slot's tile at a fixed wrap phase.
const VARIANT_PHASE_PX = [
  [SPEC.tilePx / 2, SPEC.tilePx / 2],
  [SPEC.tilePx / 4, (SPEC.tilePx * 3) / 4],
] as const;
let variantSlots = 0;
for (let albedo = 0; albedo < ALBEDO_TEXEL_DIGESTS.length; albedo += 1) {
  for (const v of [1, 2]) {
    const slot = atlasVariantSlot(albedo, v);
    if (slot === albedo) continue;
    variantSlots += 1;
    assert.equal(ATLAS_SLOT_ALBEDO[slot], albedo);
    const [dx, dy] = VARIANT_PHASE_PX[v - 1]!;
    assert.equal(slotDigest(slot), slotDigest(albedo, dx, dy), `slot ${slot} is albedo ${albedo}`);
  }
}
assert.equal(ALBEDO_TEXEL_DIGESTS.length + variantSlots, ATLAS_SLOT_COUNT);
assert.equal(variantSlots, 14, 'grass, tropical grass, dirt, sand, snow, rock and moss vary');

// Wrapped gutter, and mips stay inside their slot: a box-filtered level of the whole sheet equals
// the same level of each slot on its own, down to level 5.
const T = SPEC.tilePx;
const S = SPEC.slotPx;
const boxMip = (src: Float64Array, w: number, h: number): Float64Array => {
  const out = new Float64Array((w / 2) * (h / 2) * 4);
  for (let y = 0; y < h / 2; y += 1) {
    for (let x = 0; x < w / 2; x += 1) {
      for (let c = 0; c < 4; c += 1) {
        const at = (yy: number, xx: number) => src[(yy * w + xx) * 4 + c]!;
        out[(y * (w / 2) + x) * 4 + c] =
          (at(2 * y, 2 * x) +
            at(2 * y, 2 * x + 1) +
            at(2 * y + 1, 2 * x) +
            at(2 * y + 1, 2 * x + 1)) /
          4;
      }
    }
  }
  return out;
};
const crop = (src: Float64Array, w: number, x0: number, y0: number, size: number): Float64Array => {
  const out = new Float64Array(size * size * 4);
  for (let y = 0; y < size; y += 1)
    out.set(src.subarray(((y0 + y) * w + x0) * 4, ((y0 + y) * w + x0 + size) * 4), y * size * 4);
  return out;
};
let sheet: Float64Array = Float64Array.from(images.base.rgba);
let slotLevels: Float64Array[] = Array.from({ length: ATLAS_SLOT_COUNT }, (_, slot) =>
  crop(sheet, SPEC.width, (slot % SPEC.cols) * S, Math.floor(slot / SPEC.cols) * S, S),
);
for (let slot = 0; slot < ATLAS_SLOT_COUNT; slot += 1) {
  const own = slotLevels[slot]!;
  for (let y = 0; y < S; y += 1) {
    for (let x = 0; x < S; x += 1) {
      const [tx, ty] = [(x - T / 2 + T) % T, (y - T / 2 + T) % T];
      const a = (y * S + x) * 4;
      const b = ((ty + T / 2) * S + tx + T / 2) * 4;
      assert.equal(own[a], own[b], `slot ${slot} gutter texel (${x}, ${y}) wraps the tile`);
    }
  }
}
for (let level = 1, w = SPEC.width, size = S; level <= 5; level += 1) {
  sheet = boxMip(sheet, w, SPEC.height >> (level - 1));
  w /= 2;
  size /= 2;
  slotLevels = slotLevels.map((own) => boxMip(own, size * 2, size * 2));
  for (let slot = 0; slot < ATLAS_SLOT_COUNT; slot += 1) {
    const region = crop(
      sheet,
      w,
      (slot % SPEC.cols) * size,
      Math.floor(slot / SPEC.cols) * size,
      size,
    );
    assert.deepEqual(region, slotLevels[slot], `slot ${slot} mip ${level} mixes another slot`);
  }
}

// One world hash drives every choice: variants draw 70/20/10, the 8 orientations draw evenly, and
// the road palette draw is independent of both.
const variantCounts = [0, 0, 0];
const orientCounts = new Array<number>(8).fill(0);
let paletteSum = 0;
let paletteVariant0 = 0;
let variant0 = 0;
for (let x = -64; x < 64; x += 1) {
  for (let z = -64; z < 64; z += 1) {
    for (const y of [-3, 0, 7, 21]) {
      const h = worldBlockHash(x, y, z, 12);
      const v = blockVariant(h);
      variantCounts[v] = variantCounts[v]! + 1;
      orientCounts[blockOrientation(h)] = orientCounts[blockOrientation(h)]! + 1;
      const p = blockPaletteUnit(h);
      paletteSum += p;
      if (v === 0) {
        variant0 += 1;
        paletteVariant0 += p;
      }
    }
  }
}
const draws = 128 * 128 * 4;
for (const [i, share] of [0.7, 0.2, 0.1].entries()) {
  assert.ok(Math.abs(variantCounts[i]! / draws - share) < 0.01, `variant ${i} share`);
}
assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf('grass_top')], 1);

// glTF/OpenGL Y-up: tile height rising toward image-up (lower rows) tilts the normal toward
// image-down, so the terrain atlas green must drop below 128 like the chart normal path.
const rampUp = new Float32Array(64 * 64);
for (let y = 0; y < 64; y += 1) rampUp.fill(1 - y / 63, y * 64, y * 64 + 64);
const rampTexel = new Uint8Array(4);
writeTileNormalTexel(rampTexel, 0, rampUp, 32, 32, 4);
assert.ok(rampTexel[1]! < 120, `terrain ramp toward image-up gives G < 128, got ${rampTexel[1]}`);
assert.equal(rampTexel[0], 128, 'pure vertical terrain ramp has neutral R=128');
assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf('bridge_timber')], 0);
for (const n of orientCounts) assert.ok(Math.abs(n / draws - 0.125) < 0.01, 'orientation share');
assert.ok(Math.abs(paletteSum / draws - 0.5) < 0.01, 'palette draw mean');
assert.ok(Math.abs(paletteVariant0 / variant0 - 0.5) < 0.01, 'palette draw independent of variant');
assert.notEqual(worldBlockHash(3, 4, 5, 12), worldBlockHash(3, 4, 5, 13), 'seed enters the hash');
assert.notEqual(worldBlockHash(3, 4, 5, 12), worldBlockHash(3, 5, 5, 12), 'y enters the hash');

// Walkable ground tiles stay low-contrast (luma CV) and crack-free so fields read as turf and soil.
const earthPath = virtualLibraryLogicalPath('std/sprite/tile/earth');
for (const tile of ['grass_top', 'dirt', 'dirt_path']) {
  const px = compileExportedModuleTile(files, earthPath, tile).product.raster.rgba.copy();
  const luma: number[] = [];
  for (let i = 0; i < px.length; i += 4) {
    luma.push(0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!);
  }
  const mean = luma.reduce((a, b) => a + b, 0) / luma.length;
  const sd = Math.sqrt(luma.reduce((a, b) => a + (b - mean) ** 2, 0) / luma.length);
  assert.ok(sd / mean < 0.16, `${tile} luma CV ${(sd / mean).toFixed(3)} must stay < 0.16`);
}
const earthSource = files.get(earthPath)!.source;
for (const tile of ['dirt', 'dirt_path']) {
  const body = earthSource
    .slice(earthSource.indexOf(`export tile ${tile} {`))
    .split('export tile')[1]!;
  assert.ok(!/pattern crack/u.test(body), `${tile} must not draw crack lines`);
}

console.log(
  `worldatlas64: ${TERRAIN_ATLAS_TILES.length} tiles, ${ATLAS_SLOT_COUNT} slots, ${SPEC.width}x${SPEC.height} atlas verified`,
);
