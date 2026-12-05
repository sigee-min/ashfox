import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeVirtualModule, virtualLibraryLogicalPath, type DirectoryFile } from '../../src';
import { compileExportedModuleTile } from '../../src/compiler/directory/sprite';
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
  compileTerrainTileSurfaces,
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
const NON_WORLD_TILE_MODULES = ['earth', 'stone', 'foliage', 'wood', 'platform', 'urban'] as const;

const files = new Map<string, DirectoryFile>();
for (const mod of NON_WORLD_TILE_MODULES) {
  const spec = `std/sprite/tile/${mod}`;
  const logicalPath = virtualLibraryLogicalPath(spec);
  const source = fs.readFileSync(path.join(REPO_ROOT, logicalPath), 'utf8');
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
const atlasRepeat = buildTerrainPbrAtlas({ blocks: { tilePx: 128 } });
assert.deepEqual(atlas.baseColorPng, atlasRepeat.baseColorPng, 'deterministic baseColorPng');
assert.deepEqual(atlas.normalPng, atlasRepeat.normalPng, 'deterministic normalPng');
assert.deepEqual(atlas.metallicRoughnessPng, atlasRepeat.metallicRoughnessPng, 'deterministic ORM');
assert.deepEqual(atlas.heightPng, atlasRepeat.heightPng, 'deterministic heightPng');
assert.ok(atlas.baseColorPng.byteLength > 8192);
assert.ok(atlas.normalPng.byteLength > 8192);
assert.ok(atlas.metallicRoughnessPng.byteLength > 4096);
assert.ok(atlas.heightPng.byteLength > 4096);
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
assert.ok(topGrass[1] > topGrass[0], 'grass_lip top should be natural green');
assert.ok(botSoil[0] > botSoil[2], 'grass_lip bottom should be warm textured earth');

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

assert.equal(SPEC.tilePx, 128);
assert.equal(SPEC.tilePx, TERRAIN_TILE_PX);
const isPow2 = (v: number): boolean => v > 0 && (v & (v - 1)) === 0;
for (const px of [16, 32, 64, 128] as TerrainTilePx[]) {
  const spec = terrainAtlasSpec(px, ATLAS_SLOT_COUNT);
  assert.equal(spec.slotPx, px * 2, `${px}px slot`);
  assert.equal(spec.gutterPx, px / 2, `${px}px gutter`);
  assert.ok(
    isPow2(spec.width) && isPow2(spec.height),
    `${px}px atlas ${spec.width}x${spec.height}`,
  );
  assert.ok(spec.cols * spec.rows >= ATLAS_SLOT_COUNT, `${px}px atlas holds every slot`);
  assert.ok(spec.cols * spec.rows < ATLAS_SLOT_COUNT * 2, `${px}px atlas smallest POT grid`);
  const scaled = buildTerrainPbrAtlas({ blocks: { tilePx: px } });
  const dec = decodePngBytesRgba(scaled.baseColorPng)!;
  assert.deepEqual([dec.width, dec.height], [spec.width, spec.height]);
}
assert.deepEqual([SPEC.width, SPEC.height], [2048, 2048]);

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
  height: decoded(atlas.heightPng),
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
const digest16 = (bytes: Uint8Array): string =>
  crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);

const slotDigest = (slot: number, dx = 0, dy = 0): string =>
  [images.base, images.mr, images.normal, images.height]
    .map((im) => digest16(innerTile(im, slot, dx, dy)))
    .join(' ');

const ALBEDO_SLOT_COUNT = 29;
const VARIANT_PHASE_PX = [
  [SPEC.tilePx / 2, SPEC.tilePx / 2],
  [SPEC.tilePx / 4, (SPEC.tilePx * 3) / 4],
] as const;
let variantSlots = 0;
for (let albedo = 0; albedo < ALBEDO_SLOT_COUNT; albedo += 1) {
  assert.equal(ATLAS_SLOT_ALBEDO[albedo], albedo, `slot ${albedo} is its own albedo slot`);
  for (const v of [1, 2]) {
    const slot = atlasVariantSlot(albedo, v);
    if (slot === albedo) continue;
    variantSlots += 1;
    assert.equal(ATLAS_SLOT_ALBEDO[slot], albedo);
    const [dx, dy] = VARIANT_PHASE_PX[v - 1]!;
    assert.equal(slotDigest(slot), slotDigest(albedo, dx, dy), `slot ${slot} is albedo ${albedo}`);
  }
}
assert.equal(ALBEDO_SLOT_COUNT + variantSlots + PROP_SURFACE_ROLES.length, ATLAS_SLOT_COUNT);
assert.ok(
  ATLAS_SLOT_COUNT <= 64,
  `atlas slot count ${ATLAS_SLOT_COUNT} must stay <= 64 (2048x2048)`,
);
assert.equal(variantSlots, 14, 'grass, tropical grass, dirt, sand, snow, rock and moss vary');

for (const role of PROP_SURFACE_ROLES) {
  const slot = propRoleSlotIndex(role);
  const [u0, v0, u1, v1] = propRoleUvRect(role);
  assert.ok(Math.abs((u1 - u0) * SPEC.width - SPEC.tilePx) < 1e-9, `${role} rect width`);
  assert.ok(Math.abs((v1 - v0) * SPEC.height - SPEC.tilePx) < 1e-9, `${role} rect height`);
  const baseTile = innerTile(images.base, slot);
  const mrTile = innerTile(images.mr, slot);
  const normTile = innerTile(images.normal, slot);
  const heightTile = innerTile(images.height, slot);
  let [minLum, maxLum, maxSlope, metalSum, roughSum, minAo, minH, maxH] = [
    255, 0, 0, 0, 0, 255, 255, 0,
  ];
  for (let i = 0; i < baseTile.length; i += 4) {
    minLum = Math.min(minLum, baseTile[i]!);
    maxLum = Math.max(maxLum, baseTile[i]!);
    minAo = Math.min(minAo, mrTile[i]!);
    roughSum += mrTile[i + 1]! / 255;
    metalSum += mrTile[i + 2]! / 255;
    minH = Math.min(minH, heightTile[i]!);
    maxH = Math.max(maxH, heightTile[i]!);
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
let pebbleMinAo = 255;
for (let i = 0; i < pebbleMr.length; i += 4) pebbleMinAo = Math.min(pebbleMinAo, pebbleMr[i]!);
assert.ok(pebbleMinAo < 225, `riverbed_pebble ORM R cavity AO expected < 225, got ${pebbleMinAo}`);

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
    assert.ok(TERRAIN_ATLAS_TILES.includes(nt as never), `${tile} resolves (${lx},${ly})`);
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

const variantCounts = [0, 0, 0];
const orientCounts = new Array<number>(8).fill(0);
let [paletteSum, paletteVariant0, variant0] = [0, 0, 0];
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
for (const groundTile of [
  'grass_top',
  'dirt',
  'dirt_path',
  'beach_sand',
  'snow_top',
  'moss',
] as const) {
  assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf(groundTile)], 1);
}
assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf('bridge_timber')], 0);
assert.equal(ATLAS_TILE_ORIENTABLE[TERRAIN_ATLAS_TILES.indexOf('dark_basalt')], 0);
for (const n of orientCounts) assert.ok(Math.abs(n / draws - 0.125) < 0.01, 'orientation share');
assert.ok(Math.abs(paletteSum / draws - 0.5) < 0.01, 'palette draw mean');
assert.ok(Math.abs(paletteVariant0 / variant0 - 0.5) < 0.01, 'palette independent');
assert.notEqual(worldBlockHash(3, 4, 5, 12), worldBlockHash(3, 4, 5, 13), 'seed enters hash');
assert.notEqual(worldBlockHash(3, 4, 5, 12), worldBlockHash(3, 5, 5, 12), 'y enters hash');

// Walkable ground tiles stay low-contrast (luma CV < 0.16) and free of neon greens.
const surfaces = compileTerrainTileSurfaces(128);
for (const tile of ['grass_top', 'dirt', 'dirt_path']) {
  const px = surfaces.get(tile)!.rgba;
  const luma: number[] = [];
  for (let i = 0; i < px.length; i += 4) {
    luma.push(0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!);
    if (tile === 'grass_top') assert.ok(px[i + 1]! < 165, 'no neon green in grass_top');
  }
  const mean = luma.reduce((a, b) => a + b, 0) / luma.length;
  const sd = Math.sqrt(luma.reduce((a, b) => a + (b - mean) ** 2, 0) / luma.length);
  assert.ok(sd / mean < 0.16, `${tile} luma CV ${(sd / mean).toFixed(3)} must stay < 0.16`);
}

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
