import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeVirtualModule, virtualLibraryLogicalPath, type DirectoryFile } from '../../src';
import { compileExportedModuleTile } from '../../src/compiler/directory/sprite';
import { WORLD_STD_TILE_SOURCES } from '../../src/export/targets/gltf/world/stdTileSources';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
type DecodedPngRgba = NonNullable<ReturnType<typeof decodePngBytesRgba>>;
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
  propRoleSlotIndex,
  propRoleUvRect,
} from '../../src/export/targets/gltf/world/worldAtlas';
import {
  PROP_SURFACE_ROLES,
  TERRAIN_TILE_FAMILIES,
  resolveTileTexel,
} from '../../src/export/targets/gltf/world/worldAtlasPbr';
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
const TILE_MODULES = [
  'earth',
  'ground',
  'turf',
  'snow',
  'stone',
  'gravel',
  'cliff',
  'basalt',
  'cave',
  'foliage',
  'wood',
  'platform',
  'urban',
] as const;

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
  assert.ok(tiles.length >= 1, `Expected exported tiles in ${spec}`);
  for (const exp of tiles) {
    // Terrain block tiles are authored at 32px block scale; other std tiles stay 64px.
    const size = (TERRAIN_ATLAS_TILES as readonly string[]).includes(exp.name) ? 32 : 64;
    const compiled = compileExportedModuleTile(files, desc.logicalPath, exp.name);
    assert.equal(compiled.product.raster.width, size, `${spec}#${exp.name} width`);
    assert.equal(compiled.product.raster.height, size, `${spec}#${exp.name} height`);
  }
}

const atlas = buildTerrainPbrAtlas();
assert.ok(atlas.baseColorPng.byteLength > 2048);
assert.ok(atlas.normalPng.byteLength > 2048);
assert.ok(atlas.metallicRoughnessPng.byteLength > 1024);
assert.equal(TERRAIN_ATLAS_TILES.includes('dirt'), true);
assert.equal(TERRAIN_ATLAS_TILES.includes('dirt_path'), true);

const decodedAtlas = decodePngBytesRgba(atlas.baseColorPng)!;
const [gu0, gv0, gu1, gv1] = atlasTileUvRect('grass_lip');
const sampleDecodedGrassLip = (
  uLocal: number,
  vLocal: number,
): readonly [number, number, number] => {
  const px = Math.floor((gu0 + (gu1 - gu0) * uLocal) * decodedAtlas.width);
  const py = Math.floor((gv0 + (gv1 - gv0) * vLocal) * decodedAtlas.height);
  const off = (py * decodedAtlas.width + px) * 4;
  return [decodedAtlas.rgba[off]!, decodedAtlas.rgba[off + 1]!, decodedAtlas.rgba[off + 2]!];
};
const topGrass = sampleDecodedGrassLip(0.5, 0.05);
const botSoil = sampleDecodedGrassLip(0.5, 0.72);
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
assert.deepEqual([SPEC.width, SPEC.height], [512, 512]);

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
  '5b594aa8f405e0f8 7fd726f4ef3ad225 95532b626469c466',
  'd6f36fe7ce47266a 631674be5f07c739 a79ff8872cea1183',
  'a95fa7c68f49aa1c 22a39b9c4faabe43 f3f39a19bd0c199a',
  '6226c4cf03356a08 2a64a4579a5b5fa0 6ef39e0617019527',
  '48c0ef22313ec119 dd21ff2c0fba8bc0 b416d5fec9b204cb',
  '682ffcacb48afee0 3d2bfee651dad61f 824c71858bf4e304',
  '1df98d880cb0fb81 17fec1135894e2ef 679f153b29b1f9ff',
  'b976d483fa6ed8b7 1ce45f740c45800d 8d3a9bd994b61877',
  '4f8e8128de3f5211 28ec50dccdd4c846 21e75415bb8eeaf8',
  '022fcff5aca8aa84 1e4024180cf7197a ddb84b6c23c65d87',
  'eb583cb6e96d9b35 97249bd3df1e1c1c 44e4809a5cf16bfd',
  'f33d594fb10e58ae 482c50198f360040 95b2b012274321e8',
  '9d245de39dccf608 8637335b0b6da26e 73c71b8537f075a9',
  '2b947b8f6f0acfaf 062c4153607644da 4cfedb0cdaed306a',
  '90b6db081e7adb18 7b04de837e8ce802 26c4db6c3ed9ec08',
  '7ccb6a99e6579fda c54843f8a7d228d6 073ab938ca1d41a6',
  '46eda13f15361168 e54eb9d1f819b00c 42ec3a6d71cea975',
  'a84547bb95bd9b67 789d5a7432d9d370 357e6cfcb4f8fae3',
  '218b539afb650d37 856f05a89a66d0be bf9a2a68772a42f6',
  'f8aefdec0d20c204 4416c785e6d38882 e57b68dc9b8452a4',
  'ca2c8fb30c4900e1 2f2a3df8d7bae48a 78f358f274dcfe3e',
  '205c2ac9d2744c07 87440067d19d6cd9 b2c5ccd9c63f3af3',
  '2b39b9fe31b1cc94 c3ec48fa71bdb205 74cc4343f260af66',
  'e908f96dcbe1ecd2 5e2d660009132d46 c3a16b1d45a09360',
  '511fd9a6db716b66 764040bdb0f7da54 7b1137127961efbc',
  '63f5d15c9e5a32ee e4b97fc0c80162ae 0797534d27c376fa',
  'c07835ff0f8bba18 5af9fed1eac37300 660cf41abdf69ef7',
  'fa4d598b613ab6d7 13c0abc2b7fc24cd d9b0740d50d11e2d',
  'b8210990a3f90889 7fd726f4ef3ad225 95532b626469c466',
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
assert.equal(
  ALBEDO_TEXEL_DIGESTS.length + variantSlots + PROP_SURFACE_ROLES.length,
  ATLAS_SLOT_COUNT,
);
assert.ok(ATLAS_SLOT_COUNT <= 64, `atlas slot count ${ATLAS_SLOT_COUNT} must stay <= 64 (512x512)`);
assert.equal(variantSlots, 14, 'grass, tropical grass, dirt, sand, snow, rock and moss vary');

// Prop role PBR slots: valid UV rects, calm neutral luminance for genre-agnostic tinting,
// non-flat tangent-space normals, and proper metallic/roughness ranges.
for (const role of PROP_SURFACE_ROLES) {
  const slot = propRoleSlotIndex(role);
  const [u0, v0, u1, v1] = propRoleUvRect(role);
  assert.ok(Math.abs((u1 - u0) * SPEC.width - SPEC.tilePx) < 1e-9, `${role} rect width`);
  assert.ok(Math.abs((v1 - v0) * SPEC.height - SPEC.tilePx) < 1e-9, `${role} rect height`);
  const baseTile = innerTile(images.base, slot);
  const mrTile = innerTile(images.mr, slot);
  const normTile = innerTile(images.normal, slot);
  let minLum = 255;
  let maxLum = 0;
  let maxSlope = 0;
  let metalSum = 0;
  let roughSum = 0;
  for (let i = 0; i < baseTile.length; i += 4) {
    const lum = baseTile[i]!;
    minLum = Math.min(minLum, lum);
    maxLum = Math.max(maxLum, lum);
    roughSum += mrTile[i + 1]! / 255;
    metalSum += mrTile[i + 2]! / 255;
    const nx = normTile[i]! / 255 - 0.5;
    const ny = normTile[i + 1]! / 255 - 0.5;
    maxSlope = Math.max(maxSlope, Math.hypot(nx, ny));
  }
  const pxCount = baseTile.length / 4;
  assert.ok(minLum >= 120 && maxLum <= 255, `${role} luminance [${minLum}, ${maxLum}] neutral`);
  assert.ok(maxSlope > 0.015, `${role} normal map must have non-flat relief (slope=${maxSlope})`);
  const meanMetal = metalSum / pxCount;
  const meanRough = roughSum / pxCount;
  if (role === 'prop_metal') {
    assert.ok(meanMetal > 0.7 && meanRough < 0.55, `${role} metallic/roughness`);
  } else {
    assert.ok(meanMetal < 0.1, `${role} should be non-metallic (got ${meanMetal})`);
  }
}

// Continuing gutter (wrapping, lip clamp, or family window), and mips stay inside their slot:
// a box-filtered level of the whole sheet equals the same level of each slot on its own.
const T = SPEC.tilePx;
const S = SPEC.slotPx;
const CONTINUING_TILES = new Set<string>([
  'grass_lip',
  'snow_lip',
  ...Object.values(TERRAIN_TILE_FAMILIES).flat(),
]);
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
  const tile = TERRAIN_ATLAS_TILES[ATLAS_SLOT_ALBEDO[slot]!];
  if (tile && CONTINUING_TILES.has(tile)) {
    const [nt, lx, ly] = resolveTileTexel(tile, T, 0, T);
    assert.ok(
      TERRAIN_ATLAS_TILES.includes(nt as never),
      `${tile} resolves right edge (${lx},${ly})`,
    );
    continue;
  }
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
for (const groundTile of [
  'grass_top',
  'dirt',
  'dirt_path',
  'beach_sand',
  'snow_top',
  'moss',
] as const) {
  assert.equal(
    ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf(groundTile)],
    1,
    `${groundTile} must be orientable to prevent flat terrain repetition`,
  );
}
assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf('bridge_timber')], 0);
assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf('dark_basalt')], 0);
for (const n of orientCounts) assert.ok(Math.abs(n / draws - 0.125) < 0.01, 'orientation share');
assert.ok(Math.abs(paletteSum / draws - 0.5) < 0.01, 'palette draw mean');
assert.ok(Math.abs(paletteVariant0 / variant0 - 0.5) < 0.01, 'palette draw independent of variant');
assert.notEqual(worldBlockHash(3, 4, 5, 12), worldBlockHash(3, 4, 5, 13), 'seed enters the hash');
assert.notEqual(worldBlockHash(3, 4, 5, 12), worldBlockHash(3, 5, 5, 12), 'y enters the hash');

// Walkable ground tiles stay low-contrast (luma CV) and crack-free so fields read as turf and soil.
const earthPath = virtualLibraryLogicalPath('std/sprite/tile/earth');
const groundPath = virtualLibraryLogicalPath('std/sprite/tile/ground');
for (const tile of ['grass_top', 'dirt', 'dirt_path']) {
  const modPath = tile === 'dirt_path' ? groundPath : earthPath;
  const px = compileExportedModuleTile(files, modPath, tile).product.raster.rgba.copy();
  const luma: number[] = [];
  for (let i = 0; i < px.length; i += 4) {
    luma.push(0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!);
  }
  const mean = luma.reduce((a, b) => a + b, 0) / luma.length;
  const sd = Math.sqrt(luma.reduce((a, b) => a + (b - mean) ** 2, 0) / luma.length);
  assert.ok(sd / mean < 0.16, `${tile} luma CV ${(sd / mean).toFixed(3)} must stay < 0.16`);
}
for (const tile of ['dirt', 'dirt_path']) {
  const source = files.get(tile === 'dirt_path' ? groundPath : earthPath)!.source;
  const body = source.slice(source.indexOf(`export tile ${tile} {`)).split('export tile')[1]!;
  assert.ok(!/pattern crack/u.test(body), `${tile} must not draw crack lines`);
}

console.log(
  `worldatlas64: ${TERRAIN_ATLAS_TILES.length} terrain + ${PROP_SURFACE_ROLES.length} prop roles (${ATLAS_SLOT_COUNT} slots, ${SPEC.width}x${SPEC.height}) + ${TILE_MODULES.length} std/sprite/tile/*.ashfox sizes verified`,
);
