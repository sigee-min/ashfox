import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeVirtualModule, virtualLibraryLogicalPath, type DirectoryFile } from '../../src';
import { compileExportedModuleTile } from '../../src/compiler/directory/sprite';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
type DecodedPngRgba = NonNullable<ReturnType<typeof decodePngBytesRgba>>;
import {
  ATLAS_SLOT_ALBEDO,
  ATLAS_SLOT_COUNT,
  ATLAS_TILE_UV_RECTS,
  TERRAIN_ATLAS_SPEC,
  TERRAIN_ATLAS_TILES,
  atlasTileIndex,
  buildTerrainPbrAtlas,
  compileTerrainTileSurfaces,
  propRoleSlotIndex,
  propRoleUvRect,
  resolveAnyTileLayer,
} from '../../src/export/targets/gltf/world/worldAtlas';
import {
  ARCH_SURFACE_ROLES,
  PROP_SURFACE_ROLES,
  TERRAIN_TILE_FAMILIES,
} from '../../src/export/targets/gltf/world/worldAtlasPbr';
import {
  TERRAIN_TILE_PX,
  terrainAtlasSpec,
  type TerrainTilePx,
} from '../../src/export/targets/gltf/world/worldAtlasSpec';
import { worldBlockHash } from '../../src/export/targets/gltf/world/worldBlockHash';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const NON_WORLD_TILE_MODULES = ['earth', 'stone', 'foliage', 'wood'] as const;

const files = new Map<string, DirectoryFile>();
for (const mod of NON_WORLD_TILE_MODULES) {
  const spec = `std/sprite/tile/${mod}`;
  const logicalPath = virtualLibraryLogicalPath(spec);
  const source = fs.readFileSync(path.join(REPO_ROOT, 'packages', logicalPath), 'utf8');
  files.set(logicalPath, { path: logicalPath, source });
}

for (const mod of NON_WORLD_TILE_MODULES) {
  const spec = `std/sprite/tile/${mod}`;
  const file = files.get(virtualLibraryLogicalPath(spec))!;
  const desc = describeVirtualModule(spec, file.source);
  assert.ok(desc.exports.length >= 1, `Expected exports in ${spec}`);
  for (const exp of desc.exports.filter((e) => e.kind === 'tile')) {
    const compiled = compileExportedModuleTile(files, desc.logicalPath, exp.name);
    assert.equal(compiled.product.raster.width, 64, `${spec}#${exp.name} width`);
    assert.equal(compiled.product.raster.height, 64, `${spec}#${exp.name} height`);
  }
}

const atlas = buildTerrainPbrAtlas();
// Start with empty module and surface caches for the second bake.
const coldAtlasHashes = execFileSync(
  process.execPath,
  [
    '--always-turbofan',
    '-r',
    require.resolve('../../../../scripts/tests/tsRegister'),
    '-e',
    [
      'const { createHash } = require("node:crypto");',
      'const { buildTerrainPbrAtlas } = require(process.argv[1]);',
      'const atlas = buildTerrainPbrAtlas();',
      'const hashes = process.argv.slice(2).map(key => createHash("sha256").update(atlas[key].bytes).digest("hex"));',
      'process.stdout.write(JSON.stringify(hashes));',
    ].join('\n'),
    require.resolve('../../src/export/targets/gltf/world/worldAtlas'),
    'baseColorPng',
    'metallicRoughnessPng',
    'normalPng',
  ],
  { encoding: 'utf8' },
);
const hashes = [
  atlas.baseColorPng.bytes,
  atlas.metallicRoughnessPng.bytes,
  atlas.normalPng.bytes,
].map((data) => createHash('sha256').update(data).digest('hex'));
assert.deepEqual(
  hashes,
  JSON.parse(coldAtlasHashes),
  'cold optimized atlas PNGs are byte-identical',
);
assert.ok(atlas.baseColorPng.bytes.byteLength > 8192);
assert.ok(atlas.normalPng.bytes.byteLength > 8192);
assert.ok(atlas.metallicRoughnessPng.bytes.byteLength > 4096);
assert.equal(TERRAIN_ATLAS_TILES.includes('dirt'), true);
assert.equal(TERRAIN_ATLAS_TILES.includes('dirt_path'), true);
assert.equal(TERRAIN_ATLAS_TILES.includes('asphalt_road'), true);
assert.equal(TERRAIN_ATLAS_TILES.includes('concrete_slab'), true);
assert.equal(
  TERRAIN_ATLAS_TILES.some((t) => t.endsWith('_lip')),
  false,
  'no *_lip tiles remain in TERRAIN_ATLAS_TILES',
);
for (const purged of ['prop_bark_top', 'prop_leaf_birch', 'prop_leaf_needle', 'prop_leaf_frond']) {
  assert.equal(
    (PROP_SURFACE_ROLES as readonly string[]).includes(purged),
    false,
    `${purged} purged from PROP_SURFACE_ROLES`,
  );
}

const decodedAtlas = decodePngBytesRgba(atlas.baseColorPng.bytes)!;
const tileUvRect = (
  tile: (typeof TERRAIN_ATLAS_TILES)[number],
): readonly [number, number, number, number] => {
  const off = atlasTileIndex(tile) * 4;
  return [
    ATLAS_TILE_UV_RECTS[off]!,
    ATLAS_TILE_UV_RECTS[off + 1]!,
    ATLAS_TILE_UV_RECTS[off + 2]!,
    ATLAS_TILE_UV_RECTS[off + 3]!,
  ];
};

const sampleDecodedTile = (
  tile: (typeof TERRAIN_ATLAS_TILES)[number],
  uLocal: number,
  vLocal: number,
): readonly [number, number, number] => {
  const [tu0, tv0, tu1, tv1] = tileUvRect(tile);
  const px = Math.floor((tu0 + (tu1 - tu0) * uLocal) * decodedAtlas.width);
  const py = Math.floor((tv0 + (tv1 - tv0) * vLocal) * decodedAtlas.height);
  const off = (py * decodedAtlas.width + px) * 4;
  return [decodedAtlas.rgba[off]!, decodedAtlas.rgba[off + 1]!, decodedAtlas.rgba[off + 2]!];
};
const topGrass = sampleDecodedTile('grass_top', 0.5, 0.5);
const botSoil = sampleDecodedTile('dirt', 0.5, 0.5);
assert.ok(topGrass[1] > topGrass[0], 'grass_top should be natural green');
assert.ok(botSoil[0] > botSoil[2], 'dirt should be warm textured earth');

const SPEC = TERRAIN_ATLAS_SPEC;
for (const tile of TERRAIN_ATLAS_TILES) {
  const [u0, v0, u1, v1] = tileUvRect(tile);
  assert.ok(Math.abs((u1 - u0) * SPEC.width - SPEC.tilePx) < 1e-9, `${tile} rect width`);
  assert.ok(Math.abs((v1 - v0) * SPEC.height - SPEC.tilePx) < 1e-9, `${tile} rect height`);
}
assert.equal(TERRAIN_ATLAS_TILES.includes('grass_top'), true);

assert.equal(SPEC.tilePx, 128);
assert.equal(SPEC.tilePx, TERRAIN_TILE_PX);
const isPow2 = (v: number): boolean => v > 0 && (v & (v - 1)) === 0;
const ormhDifference = (first: Uint8Array, second: Uint8Array, px: TerrainTilePx): string => {
  const a = decodePngBytesRgba(first);
  const b = decodePngBytesRgba(second);
  if (!a || !b) return 'an independently baked PNG did not decode';
  if (a.width !== b.width || a.height !== b.height) return 'decoded dimensions differ';
  const index = a.rgba.findIndex((value, i) => value !== b.rgba[i]);
  if (index === -1) return 'decoded RGBA is identical; PNG encoding differs';
  const pixel = Math.floor(index / 4);
  const x = pixel % a.width;
  const y = Math.floor(pixel / a.width);
  const slot = Math.floor(y / px) * (a.width / px) + Math.floor(x / px);
  const channel = ['AO', 'roughness', 'metallic', 'height'][index % 4];
  return `slot ${slot} texel (${x % px}, ${y % px}) ${channel}: ${a.rgba[index]} !== ${b.rgba[index]}`;
};
for (const px of [16, 32, 64, 128] as TerrainTilePx[]) {
  const spec = terrainAtlasSpec(px, ATLAS_SLOT_COUNT);
  assert.equal(spec.slotPx, px, `${px}px Texture2DArray cell`);
  assert.equal(spec.gutterPx, 0, `${px}px zero-gutter array packing`);
  assert.ok(
    isPow2(spec.width) && isPow2(spec.height),
    `${px}px atlas ${spec.width}x${spec.height}`,
  );
  assert.ok(spec.cols * spec.rows >= ATLAS_SLOT_COUNT, `${px}px atlas holds every slot`);
  assert.ok(spec.cols * spec.rows < ATLAS_SLOT_COUNT * 2, `${px}px atlas smallest POT grid`);
  const scaled = buildTerrainPbrAtlas({ blocks: { tilePx: px } });
  if (px !== TERRAIN_TILE_PX) {
    const rebuilt = buildTerrainPbrAtlas({ blocks: { tilePx: px } });
    const first = scaled.metallicRoughnessPng.bytes;
    const second = rebuilt.metallicRoughnessPng.bytes;
    const comparison = Buffer.compare(first, second);
    assert.equal(
      comparison,
      0,
      `${px}px independently baked ORMH PNG bytes${comparison === 0 ? '' : `: ${ormhDifference(first, second, px)}`}`,
    );
  }
  const dec = decodePngBytesRgba(scaled.baseColorPng.bytes)!;
  assert.deepEqual([dec.width, dec.height], [spec.width, spec.height]);
}
assert.deepEqual([SPEC.width, SPEC.height], [1024, 2048]);

const decoded = (png: Uint8Array): DecodedPngRgba => {
  const img = decodePngBytesRgba(png);
  assert.ok(img, 'atlas PNG decodes');
  assert.deepEqual([img.width, img.height], [SPEC.width, SPEC.height]);
  return img;
};
const images = {
  base: decoded(atlas.baseColorPng.bytes),
  mr: decoded(atlas.metallicRoughnessPng.bytes),
  normal: decoded(atlas.normalPng.bytes),
};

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
for (const tile of [
  'grass_top',
  'cobble_road',
  'dirt_path',
  'alpine_cliff',
  'stone_bricks',
  'plaster_cream',
  'arch_roof_clay',
  'slate_shingles',
  'hay_side',
  'oak_planks',
  'spruce_log_side',
]) {
  const pixels = innerTile(images.base, resolveAnyTileLayer(tile));
  const reds = pixels.filter((_, i) => i % 4 === 0);
  const mean = reds.reduce((sum, channel) => sum + channel, 0) / reds.length;
  const variance = reds.reduce((sum, channel) => sum + (channel - mean) ** 2, 0) / reds.length;
  assert.ok(variance > 4, `${tile} exported albedo variance: ${variance}`);
}

const ALBEDO_SLOT_COUNT = TERRAIN_ATLAS_TILES.length + 1;
for (let albedo = 0; albedo < ALBEDO_SLOT_COUNT; albedo += 1) {
  assert.equal(ATLAS_SLOT_ALBEDO[albedo], albedo, `slot ${albedo} is its own albedo slot`);
}
assert.equal(
  ALBEDO_SLOT_COUNT + PROP_SURFACE_ROLES.length + ARCH_SURFACE_ROLES.length,
  ATLAS_SLOT_COUNT,
);
assert.ok(
  ATLAS_SLOT_COUNT < 127,
  `atlas slot count ${ATLAS_SLOT_COUNT} must fit in the greedy face key`,
);

for (const role of PROP_SURFACE_ROLES) {
  const slot = propRoleSlotIndex(role);
  const [u0, v0, u1, v1] = propRoleUvRect(role);
  assert.ok(Math.abs((u1 - u0) * SPEC.width - SPEC.tilePx) < 1e-9, `${role} rect width`);
  assert.ok(Math.abs((v1 - v0) * SPEC.height - SPEC.tilePx) < 1e-9, `${role} rect height`);
  const baseTile = innerTile(images.base, slot);
  const mrTile = innerTile(images.mr, slot);
  const normTile = innerTile(images.normal, slot);
  let [minLum, maxLum, maxSlope, metalSum, roughSum, minAo, minH, maxH] = [
    255, 0, 0, 0, 0, 255, 255, 0,
  ];
  for (let i = 0; i < baseTile.length; i += 4) {
    minLum = Math.min(minLum, baseTile[i]!);
    maxLum = Math.max(maxLum, baseTile[i]!);
    minAo = Math.min(minAo, mrTile[i]!);
    roughSum += mrTile[i + 1]! / 255;
    metalSum += mrTile[i + 2]! / 255;
    minH = Math.min(minH, mrTile[i + 3]!);
    maxH = Math.max(maxH, mrTile[i + 3]!);
    maxSlope = Math.max(
      maxSlope,
      Math.hypot(normTile[i]! / 255 - 0.5, normTile[i + 1]! / 255 - 0.5),
    );
  }
  const pxCount = baseTile.length / 4;
  assert.ok(minLum >= 120 && maxLum <= 255, `${role} luminance [${minLum}, ${maxLum}] neutral`);
  assert.ok(maxSlope > 0.02, `${role} normal map must have non-flat relief (slope=${maxSlope})`);
  assert.ok(maxH - minH > 20, `${role} height map has relief`);
  if (role !== 'prop_water') assert.ok(minAo < 252, `${role} ORM R channel encodes cavity AO`);
  const meanMetal = metalSum / pxCount;
  const meanRough = roughSum / pxCount;
  if (role === 'prop_metal') assert.ok(meanMetal > 0.7 && meanRough < 0.55, `${role} metallic`);
  else assert.ok(meanMetal < 0.1, `${role} non-metallic (got ${meanMetal})`);
}

// Verify ORM AO & height range on riverbed_pebble and grass_top.
const pebbleMr = innerTile(images.mr, TERRAIN_ATLAS_TILES.indexOf('riverbed_pebble'));
// This texel lies on opposite sides of the byte boundary depending on whether wear uses
// the sampler's double-precision height or the binary32 height field.
assert.equal(pebbleMr[(34 * 128 + 118) * 4 + 1], 103, 'wear uses the canonical binary32 height');
let pebbleMinAo = 255;
for (let i = 0; i < pebbleMr.length; i += 4) pebbleMinAo = Math.min(pebbleMinAo, pebbleMr[i]!);
assert.ok(pebbleMinAo < 225, `riverbed_pebble ORM R cavity AO expected < 225, got ${pebbleMinAo}`);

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
  assert.ok(slotLevels[slot]!.length === S * S * 4, `slot ${slot} array tile size`);
}
for (let level = 1, w = SPEC.width, size = S; level <= 7; level += 1) {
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

let paletteSum = 0;
for (let x = -64; x < 64; x += 1) {
  for (let z = -64; z < 64; z += 1) {
    for (const y of [-3, 0, 7, 21]) {
      const h = worldBlockHash(x, y, z, 12);
      const p = (h >>> 13) / 524288;
      paletteSum += p;
    }
  }
}
const draws = 128 * 128 * 4;
assert.ok(Math.abs(paletteSum / draws - 0.5) < 0.02, 'palette hash centered around 0.5');
assert.ok(Math.abs(paletteSum / draws - 0.5) < 0.01, 'palette draw mean');
assert.notEqual(worldBlockHash(3, 4, 5, 12), worldBlockHash(3, 4, 5, 13), 'seed enters hash');
assert.notEqual(worldBlockHash(3, 4, 5, 12), worldBlockHash(3, 5, 5, 12), 'y enters hash');

// Walkable ground tiles stay low-contrast (luma CV < 0.16) and free of neon greens.
const surfaces = compileTerrainTileSurfaces(128);
for (const tile of ['grass_top', 'dirt', 'dirt_path']) {
  const px = surfaces.get(tile)!.rgba;
  const luma: number[] = [];
  for (let i = 0; i < px.length; i += 4) {
    luma.push(0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!);
    if (tile === 'grass_top') assert.ok(px[i + 1]! < 195, 'no neon green in grass_top');
  }
  const mean = luma.reduce((a, b) => a + b, 0) / luma.length;
  const sd = Math.sqrt(luma.reduce((a, b) => a + (b - mean) ** 2, 0) / luma.length);
  assert.ok(sd / mean < 0.16, `${tile} luma CV ${(sd / mean).toFixed(3)} must stay < 0.16`);
}

for (const tile of ['grass_top', 'moss', 'grass_top_tropical']) {
  const rgba = innerTile(images.base, resolveAnyTileLayer(tile));
  let greens = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    greens += rgba[i + 1]!;
    assert.ok(rgba[i + 1]! - rgba[i]! < 55, `${tile} keeps natural olive chroma`);
  }
  assert.ok(greens / (rgba.length / 4) > 70, `${tile} retains sunlit turf detail`);
}
const grassSide = sampleDecodedTile('grass_side', 0.5, 0.08);
const grassRoots = sampleDecodedTile('grass_side', 0.5, 0.8);
assert.ok(grassSide[1] > grassSide[0], 'grass crowns sit above the ground transition');
assert.ok(grassRoots[0] > grassRoots[1], 'exposed soil occupies the lower side face');

// Continuous 4-window rock/cliff/basalt/cave families wrap seamlessly across both horizontal & vertical window joins.
for (const family of Object.values(TERRAIN_TILE_FAMILIES)) {
  for (let w = 0; w < 4; w += 1) {
    const cur = surfaces.get(family[w]!)!;
    const right = surfaces.get(family[(w + 1) % 4]!)!;
    const above = surfaces.get(family[(w + 2) % 4]!)!;
    let [sumHJoin, sumHInner, sumVJoin, sumVInner] = [0, 0, 0, 0];
    for (let i = 0; i < 128; i += 1) {
      sumHJoin += Math.abs(cur.height[i * 128 + 127]! - right.height[i * 128]!);
      sumHInner += Math.abs(cur.height[i * 128 + 127]! - cur.height[i * 128 + 126]!);
      sumVJoin += Math.abs(cur.height[i]! - above.height[127 * 128 + i]!);
      sumVInner += Math.abs(cur.height[i]! - cur.height[128 + i]!);
    }
    const hSeamExcess = (sumHJoin - sumHInner) / 128;
    const vSeamExcess = (sumVJoin - sumVInner) / 128;
    assert.ok(
      hSeamExcess < 0.04,
      `${family[w]}->right height seam excess ${hSeamExcess.toFixed(3)}`,
    );
    assert.ok(
      vSeamExcess < 0.04,
      `${family[w]}->above height seam excess ${vSeamExcess.toFixed(3)}`,
    );
  }
}

console.log(
  `worldatlas64: ${TERRAIN_ATLAS_TILES.length} terrain + ${PROP_SURFACE_ROLES.length} prop roles (${ATLAS_SLOT_COUNT} slots, ${SPEC.width}x${SPEC.height}) verified`,
);
