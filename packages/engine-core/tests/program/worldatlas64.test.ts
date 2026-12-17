import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeVirtualModule, virtualLibraryLogicalPath, type DirectoryFile } from '../../src';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import { compileExportedModuleTile } from '../../src/compiler/directory/models';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import {
  TERRAIN_TILE_PX,
  terrainAtlasSpec,
  type TerrainTilePx,
} from '../../src/export/targets/gltf/world/worldAtlasSpec';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { worldBlockHash } from '../../src/math/blockHash';
import {
  propRoles,
  records,
  terrainTiles,
  testAtlas,
  testLayer,
  testRects,
  testSlotCount,
  testSpec,
  testTile,
  testTiles,
} from '../support/atlas';
import { testSurfaceCatalog } from '../support/look';
import { showcaseEntryNames } from '../support/showcasecache';
import { compileShowcaseWorld } from '../support/showworld';
import { parseGlbJson, sha256 } from '../support/worldgltf';

type DecodedPngRgba = NonNullable<ReturnType<typeof decodePngBytesRgba>>;
const REPO_ROOT = path.resolve(__dirname, '../../../..');

// 1. Non-world tile modules compile to 64x64
{
  const files = new Map<string, DirectoryFile>();
  for (const mod of ['earth', 'stone', 'foliage', 'wood'] as const) {
    const lp = virtualLibraryLogicalPath(`std/sprite/tile/${mod}`);
    files.set(lp, {
      path: lp,
      source: fs.readFileSync(path.join(REPO_ROOT, 'packages', lp), 'utf8'),
    });
  }
  for (const mod of ['earth', 'stone', 'foliage', 'wood'] as const) {
    const spec = `std/sprite/tile/${mod}`,
      lp = virtualLibraryLogicalPath(spec);
    const desc = describeVirtualModule(spec, files.get(lp)!.source);
    assert.ok(desc.exports.length >= 1);
    for (const exp of desc.exports.filter((e) => e.kind === 'tile')) {
      const c = compileExportedModuleTile(files, desc.logicalPath, exp.name);
      assert.deepEqual([c.product.raster.width, c.product.raster.height], [64, 64]);
    }
  }
}

// 2. Cold 128px atlas SHA-256, tile inventory, UV rects, prop roles, ORM & mip isolation
const atlas = testAtlas();
assert.deepEqual(
  [atlas.baseColorPng.bytes, atlas.metallicRoughnessPng.bytes, atlas.normalPng.bytes].map((d) =>
    createHash('sha256').update(d).digest('hex'),
  ),
  [
    '2c13e2a13e2617ebd4c808414c05cf21607fc809d399fb043511c90cf3b84838',
    'b01bcc697808e09a38f8404acbf84f02af1c8777effba68988596c02dd69c9fa',
    'af2d77053ee6ea05b612b440df4ca9a7c62969dc9c2ca92a25f2ec03dcc79190',
  ],
);
assert.ok(
  atlas.baseColorPng.bytes.byteLength > 8192 &&
    atlas.normalPng.bytes.byteLength > 8192 &&
    atlas.metallicRoughnessPng.bytes.byteLength > 4096,
);
for (const t of ['dirt', 'dirt_path', 'asphalt_road', 'concrete_slab', 'grass_top'] as const)
  assert.ok(terrainTiles.includes(t), t);
assert.ok(!terrainTiles.some((t) => t.endsWith('_lip')));
for (const purged of ['prop_bark_top', 'prop_leaf_birch', 'prop_leaf_needle', 'prop_leaf_frond'])
  assert.ok(!(propRoles as readonly string[]).includes(purged));

const SPEC = testSpec;
assert.ok(SPEC.tilePx === 128 && SPEC.tilePx === TERRAIN_TILE_PX);
const decoded = (png: Uint8Array): DecodedPngRgba => {
  const img = decodePngBytesRgba(png);
  assert.ok(img && img.width === SPEC.width && img.height === SPEC.height);
  return img;
};
const images = {
  base: decoded(atlas.baseColorPng.bytes),
  mr: decoded(atlas.metallicRoughnessPng.bytes),
  normal: decoded(atlas.normalPng.bytes),
};
const tileUvRect = (tile: (typeof terrainTiles)[number]) => {
  const o = testLayer(tile) * 4;
  return [testRects[o]!, testRects[o + 1]!, testRects[o + 2]!, testRects[o + 3]!] as const;
};
const sampleTile = (tile: (typeof terrainTiles)[number], u: number, v: number) => {
  const [u0, v0, u1, v1] = tileUvRect(tile);
  const off =
    (Math.floor((v0 + (v1 - v0) * v) * images.base.height) * images.base.width +
      Math.floor((u0 + (u1 - u0) * u) * images.base.width)) *
    4;
  return [images.base.rgba[off]!, images.base.rgba[off + 1]!, images.base.rgba[off + 2]!] as const;
};
assert.ok(
  sampleTile('grass_top', 0.5, 0.5)[1] > sampleTile('grass_top', 0.5, 0.5)[0] &&
    sampleTile('dirt', 0.5, 0.5)[0] > sampleTile('dirt', 0.5, 0.5)[2],
);
assert.ok(
  sampleTile('grass_side', 0.5, 0.08)[1] > sampleTile('grass_side', 0.5, 0.08)[0] &&
    sampleTile('grass_side', 0.5, 0.8)[0] > sampleTile('grass_side', 0.5, 0.8)[1],
);
for (const tile of terrainTiles) {
  const [u0, v0, u1, v1] = tileUvRect(tile);
  assert.ok(
    Math.abs((u1 - u0) * SPEC.width - SPEC.tilePx) < 1e-9 &&
      Math.abs((v1 - v0) * SPEC.height - SPEC.tilePx) < 1e-9 &&
      records[testLayer(tile)]!.value.tiles.includes(tile),
  );
}
assert.ok(new Set(records.map((r) => r.id)).size === testSlotCount && testSlotCount <= 255);
assert.deepEqual([terrainAtlasSpec(128, 92).width, terrainAtlasSpec(128, 92).height], [1024, 2048]);
assert.equal(SPEC.width * SPEC.height, 128 ** 2 * 2 ** Math.ceil(Math.log2(testSlotCount)));

const innerTile = (img: DecodedPngRgba, slot: number): Uint8Array => {
  const T = SPEC.tilePx,
    x0 = Math.round(testRects[slot * 4]! * img.width),
    y0 = Math.round(testRects[slot * 4 + 1]! * img.height);
  const out = new Uint8Array(T * T * 4);
  for (let y = 0; y < T; y += 1)
    out.set(
      img.rgba.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + T) * 4),
      y * T * 4,
    );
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
  const reds = innerTile(images.base, testLayer(tile)).filter((_, i) => i % 4 === 0);
  const mean = reds.reduce((s, c) => s + c, 0) / reds.length;
  assert.ok(reds.reduce((s, c) => s + (c - mean) ** 2, 0) / reds.length > 4, tile);
}
for (const role of propRoles) {
  const slot = testLayer(role),
    [u0, v0, u1, v1] = testRects.slice(slot * 4, slot * 4 + 4);
  assert.ok(
    Math.abs((u1 - u0) * SPEC.width - SPEC.tilePx) < 1e-9 &&
      Math.abs((v1 - v0) * SPEC.height - SPEC.tilePx) < 1e-9,
  );
  const base = innerTile(images.base, slot),
    mr = innerTile(images.mr, slot),
    norm = innerTile(images.normal, slot);
  let minL = 255,
    maxL = 0,
    maxSlope = 0,
    metal = 0,
    rough = 0,
    minAo = 255,
    minH = 255,
    maxH = 0;
  for (let i = 0; i < base.length; i += 4) {
    minL = Math.min(minL, base[i]!);
    maxL = Math.max(maxL, base[i]!);
    minAo = Math.min(minAo, mr[i]!);
    rough += mr[i + 1]! / 255;
    metal += mr[i + 2]! / 255;
    minH = Math.min(minH, mr[i + 3]!);
    maxH = Math.max(maxH, mr[i + 3]!);
    maxSlope = Math.max(maxSlope, Math.hypot(norm[i]! / 255 - 0.5, norm[i + 1]! / 255 - 0.5));
  }
  const n = base.length / 4;
  assert.ok(
    minL >= 120 &&
      maxL <= 255 &&
      maxSlope > 0.02 &&
      maxH - minH > 20 &&
      (role === 'prop_water' || minAo < 252),
  );
  assert.ok(role === 'prop_metal' ? metal / n > 0.7 && rough / n < 0.55 : metal / n < 0.1);
}
const pebbleMr = innerTile(images.mr, testLayer('riverbed_pebble')),
  pebble = testTile('riverbed_pebble', 128);
let pebbleMinAo = 255;
for (const [i, r] of pebble.roughness.entries()) {
  assert.equal(pebbleMr[i * 4 + 1], Math.round(r * 255));
  pebbleMinAo = Math.min(pebbleMinAo, pebbleMr[i * 4]!);
}
assert.ok(pebbleMinAo < 225);

// 3. Mip isolation across 7 mip levels
{
  const S = SPEC.slotPx;
  const boxMip = (src: Float64Array, w: number, h: number) => {
    const out = new Float64Array((w / 2) * (h / 2) * 4);
    for (let y = 0; y < h / 2; y += 1)
      for (let x = 0; x < w / 2; x += 1)
        for (let c = 0; c < 4; c += 1) {
          const at = (yy: number, xx: number) => src[(yy * w + xx) * 4 + c]!;
          out[(y * (w / 2) + x) * 4 + c] =
            (at(2 * y, 2 * x) +
              at(2 * y, 2 * x + 1) +
              at(2 * y + 1, 2 * x) +
              at(2 * y + 1, 2 * x + 1)) /
            4;
        }
    return out;
  };
  const crop = (src: Float64Array, w: number, x0: number, y0: number, size: number) => {
    const out = new Float64Array(size * size * 4);
    for (let y = 0; y < size; y += 1)
      out.set(src.subarray(((y0 + y) * w + x0) * 4, ((y0 + y) * w + x0 + size) * 4), y * size * 4);
    return out;
  };
  let sheet: Float64Array = Float64Array.from(images.base.rgba);
  let slots = Array.from({ length: testSlotCount }, (_, s) =>
    crop(sheet, SPEC.width, (s % SPEC.cols) * S, Math.floor(s / SPEC.cols) * S, S),
  );
  for (let level = 1, w = SPEC.width, size = S; level <= 7; level += 1) {
    sheet = boxMip(sheet, w, SPEC.height >> (level - 1));
    w /= 2;
    size /= 2;
    slots = slots.map((own) => boxMip(own, size * 2, size * 2));
    for (let s = 0; s < testSlotCount; s += 1)
      assert.deepEqual(
        crop(sheet, w, (s % SPEC.cols) * size, Math.floor(s / SPEC.cols) * size, size),
        slots[s],
      );
  }
}

// 4. Block hash uniformity, luma/chroma bounds & periodic wrap height seams
{
  let sum = 0;
  for (let x = -64; x < 64; x += 1)
    for (let z = -64; z < 64; z += 1)
      for (const y of [-3, 0, 7, 21]) sum += (worldBlockHash(x, y, z, 12) >>> 13) / 524288;
  assert.ok(Math.abs(sum / (128 * 128 * 4) - 0.5) < 0.01);
  assert.notEqual(worldBlockHash(3, 4, 5, 12), worldBlockHash(3, 4, 5, 13));
  assert.notEqual(worldBlockHash(3, 4, 5, 12), worldBlockHash(3, 5, 5, 12));
  const surfaces = testTiles(128);
  for (const tile of ['grass_top', 'dirt', 'dirt_path']) {
    const px = surfaces.get(tile)!.rgba,
      luma: number[] = [];
    for (let i = 0; i < px.length; i += 4) {
      luma.push(0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!);
      if (tile === 'grass_top') assert.ok(px[i + 1]! < 195);
    }
    const mean = luma.reduce((a, b) => a + b, 0) / luma.length;
    assert.ok(Math.sqrt(luma.reduce((a, b) => a + (b - mean) ** 2, 0) / luma.length) / mean < 0.16);
  }
  for (const tile of ['grass_top', 'moss', 'grass_top_tropical']) {
    const rgba = innerTile(images.base, testLayer(tile));
    let greens = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      greens += rgba[i + 1]!;
      assert.ok(rgba[i + 1]! - rgba[i]! < 55);
    }
    assert.ok(greens / (rgba.length / 4) > 70);
  }
  for (const [name, cur] of surfaces) {
    let hJ = 0,
      hI = 0,
      vJ = 0,
      vI = 0;
    for (let i = 0; i < 128; i += 1) {
      hJ += Math.abs(cur.height[i * 128 + 127]! - cur.height[i * 128]!);
      hI += Math.abs(cur.height[i * 128 + 127]! - cur.height[i * 128 + 126]!);
      vJ += Math.abs(cur.height[i]! - cur.height[127 * 128 + i]!);
      vI += Math.abs(cur.height[i]! - cur.height[128 + i]!);
    }
    assert.ok((hJ - hI) / 128 < 0.04 && (vJ - vI) / 128 < 0.04, name);
  }
}

// 5. Interleaved non-default tile sizes (16/32/64px) determinism, POT packing & height normalization
{
  const isPow2 = (v: number) => v > 0 && (v & (v - 1)) === 0;
  const PNG_KEYS = ['baseColorPng', 'metallicRoughnessPng', 'normalPng'] as const;
  const BAKE_PAIRS = process.env.ASHFOX_TEST_TIER === 'standard' ? 2 : 15;
  const firstBakes = new Map<number, readonly string[]>();
  for (const px of [16, 32, 64, 128] as TerrainTilePx[]) {
    const spec = terrainAtlasSpec(px, testSlotCount);
    assert.ok(
      spec.slotPx === px &&
        spec.gutterPx === 0 &&
        isPow2(spec.width) &&
        isPow2(spec.height) &&
        spec.cols * spec.rows >= testSlotCount &&
        spec.cols * spec.rows < testSlotCount * 2,
    );
  }
  for (let bake = 1; bake <= BAKE_PAIRS * 2; bake += 1) {
    for (const tilePx of [16, 32, 64] as const) {
      const a = testAtlas({ blocks: { tilePx } });
      const hashes = PNG_KEYS.map((k) => createHash('sha256').update(a[k].bytes).digest('hex'));
      const expected = firstBakes.get(tilePx);
      if (!expected) {
        firstBakes.set(tilePx, hashes);
        const dec = decodePngBytesRgba(a.baseColorPng.bytes)!;
        const spec = terrainAtlasSpec(tilePx, testSlotCount);
        assert.deepEqual([dec.width, dec.height], [spec.width, spec.height]);
        continue;
      }
      assert.deepEqual(hashes, expected, `${tilePx}px bake ${bake}`);
      if (bake === BAKE_PAIRS * 2) {
        const dec = decodePngBytesRgba(a.metallicRoughnessPng.bytes)!,
          spec = terrainAtlasSpec(tilePx, testSlotCount);
        for (const tile of ['moss', 'prop_metal', 'arch_stone_brick', 'arch_neon_cyan']) {
          const slot = testLayer(tile),
            x0 = (slot % spec.cols) * spec.slotPx,
            y0 = Math.floor(slot / spec.cols) * spec.slotPx;
          const { height, reliefDepthM } = testTile(records[slot]!.id, tilePx);
          assert.equal(records[slot]!.recipe.value.relief, reliefDepthM);
          for (let y = 0; y < tilePx; y += 1)
            for (let x = 0; x < tilePx; x += 1) {
              assert.equal(
                dec.rgba[((y0 + y) * spec.width + x0 + x) * 4 + 3]!,
                Math.round(Math.max(0, Math.min(1, height[y * tilePx + x]! / reliefDepthM)) * 255),
              );
            }
        }
      }
    }
  }
}

// 6. Showcase world chunk surface tables & deterministic GLB bytes
{
  const src = sourceTable(testSurfaceCatalog);
  const compileChunk = (id: string) => {
    const w = compileShowcaseWorld(id),
      c = Math.floor(w.heightfield.chunksPerAxis / 2);
    return buildWorldChunkArtifact(w, c, c);
  };
  for (const id of showcaseEntryNames('worlds')) {
    const { glbBytes: first, surfaceIds } = compileChunk(id);
    const json = parseGlbJson(first) as {
      materials: {
        extras?: {
          ashfoxTerrainArray?: {
            layerCount: number;
            pomDepthM: readonly number[];
            layers: typeof src.layers;
          };
        };
      }[];
    };
    const tables = json.materials.flatMap((m) =>
      m.extras?.ashfoxTerrainArray ? [m.extras.ashfoxTerrainArray] : [],
    );
    assert.equal(tables.length, 1);
    const tbl = tables[0]!;
    assert.ok(
      tbl.layers.length === tbl.layerCount &&
        tbl.layerCount === surfaceIds.length &&
        surfaceIds.length > 0 &&
        surfaceIds.length < testSlotCount,
    );
    assert.deepEqual(surfaceIds, [...new Set(surfaceIds)].sort());
    const slots = surfaceIds.map(src.index);
    assert.deepEqual(
      tbl.layers,
      slots.map((s) => {
        const l = src.layers[s]!,
          b = slots.indexOf(l.borderLayer);
        if (l.borderLayer >= 0) assert.ok(b >= 0);
        return { ...l, borderLayer: b };
      }),
    );
    assert.deepEqual(
      tbl.pomDepthM,
      slots.map((s) => src.pomDepthM[s]),
    );
    assert.equal(sha256(first), sha256(compileChunk(id).glbBytes));
  }
}
console.log(
  `worldatlas64: ${terrainTiles.length} terrain + ${propRoles.length} prop roles (${testSlotCount} slots, ${SPEC.width}x${SPEC.height}) verified`,
);
