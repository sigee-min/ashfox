import assert from 'node:assert/strict';
import '../../src/sdk/library';
import { decodePngBytesRgba } from '../../src';
import { createSpriteWorkspaceCache } from '../../src/compiler/directory/workspace';
import { compileWorkspaceSprite } from '../../src/compiler/directory/models';
import { standardFloraFiles, standardFloraPathMap } from '../../src/project/directory/worldFlora';
import { readEmbeddedSource } from '../../src/sdk/library';
import { createFloraAtlasBuilder } from '../../src/export/targets/gltf/world/floraAtlas';
import { createCanonicalTextureRaster } from '../../src/textures/textureRecipe/raster';
import { padCutoutCell } from '../../src/textures/procedural/cutout';
import { FOLIAGE_MAX_LOD } from '../../../library/sdk/spec/foliage';

const compileDefaultFloraProduct = (id: string, stdPath: string) => {
  const { result } = compileWorkspaceSprite(
    standardFloraFiles(readEmbeddedSource),
    stdPath,
    createSpriteWorkspaceCache(),
    id,
  );
  assert.equal(result.ok, true, id);
  return result.products[0]!;
};
const compileDefaultFlora = (id: string, stdPath: string): Uint8Array =>
  compileDefaultFloraProduct(id, stdPath).raster.rgba.copy();
const library = globalThis.ASHFOX_SDK_LIBRARY!;
const stdPaths = standardFloraPathMap();
for (const id of [
  'short_grass',
  'cornflower',
  'double_tall_grass_lower',
  'double_tall_grass_upper',
]) {
  const stdPath = stdPaths.get(id)!;
  const src = library[stdPath]!;
  const blockRe = new RegExp(`(export resource ${id} : tile \\{[\\s\\S]*?)(\\n  \\})`, 'u');
  const match = src.match(blockRe);
  assert.ok(match, id);
  assert.doesNotMatch(match[1]!, /sel_out|inner_rim/);
  // Independently recompile a control with an explicit outline. Verify that
  // covered contours remain the native shape's colours before PNG padding.
  const clean = compileDefaultFlora(id, stdPath);
  try {
    globalThis.ASHFOX_SDK_LIBRARY = {
      ...library,
      [stdPath]: src.replace(
        blockRe,
        '$1\n    outline edge { mode = sel_out; strength = 1; inner_rim = true; }$2',
      ),
    };
    const rim = compileDefaultFlora(id, stdPath);
    let extra = 0,
      green = 0,
      outlined = 0,
      count = 0;
    for (let i = 0; i < clean.length; i += 4) {
      if (rim[i + 3]! >= 128 && clean[i + 3]! < 128) extra++;
      if (clean[i + 3]! >= 128 && [-4, 4, -256, 256].some((delta) => clean[i + delta + 3] === 0)) {
        green += clean[i + 1]!;
        const adjacent = [-4, 4, -256, 256].find((delta) => clean[i + delta + 3] === 0)!;
        outlined += rim[i + adjacent + 1]!;
        count++;
      }
    }
    assert.ok(extra > 30 && count > 10 && green > outlined, id);
  } finally {
    globalThis.ASHFOX_SDK_LIBRARY = library;
  }
}
const thin = (red: number, green: number) => {
  const p = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++)
    for (let x = 0; x < 64; x++) {
      const blade =
        x === y ||
        x === 63 ||
        x === 0 ||
        ((x - 32) ** 2 + (y - 32) ** 2 < 196 && (x - 32) ** 2 + (y - 32) ** 2 > 25);
      p.set(blade ? [red, green, 0, y === 1 ? 123 : 255] : [0, 0, 255, 0], 4 * (64 * y + x));
    }
  return {
    ...compileDefaultFloraProduct('short_grass', stdPaths.get('short_grass')!),
    raster: createCanonicalTextureRaster(64, 64, p),
  };
};
const sprites = new Map([
  ['short_grass', thin(255, 0)],
  ['tall_grass', thin(0, 255)],
]);
const { rgba, width } = decodePngBytesRgba(
  createFloraAtlasBuilder(compileWorkspaceSprite)(sprites).bytes,
)!;
for (const [slot, sprite] of [...sprites.values()].entries()) {
  for (let y = 0; y < 80; y++)
    for (let x = 0; x < 80; x++) {
      const i = 4 * (y * width + slot * 80 + x);
      const inner = x >= 8 && x < 72 && y >= 8 && y < 72;
      assert.equal(rgba[i + 3], inner ? sprite.raster.rgba.at(4 * ((y - 8) * 64 + x - 8) + 3) : 0);
    }
}
assert.equal(FOLIAGE_MAX_LOD, 4);
for (let level = 0; level <= FOLIAGE_MAX_LOD; level++) {
  const span = 2 ** level;
  for (const x of [8.125, 8.6, 22.35, 39.75, 62.8, 71.875])
    for (const slot of [0, 1]) {
      const u = Math.floor((slot * 80 + x) / span) * span;
      for (let v = 0; v < 80; v += span) {
        let coverage = 0,
          channel = 0;
        for (let y = v; y < v + span; y++)
          for (let j = u; j < u + span; j++) {
            const i = 4 * (width * y + j);
            assert.equal(rgba[i + slot], 255);
            assert.equal(rgba[i + 1 - slot], 0);
            assert.equal(rgba[i + 2], 0);
            channel += rgba[i + slot]!;
            coverage += rgba[i + 3]!;
          }
        const a = coverage / (255 * span * span);
        for (const bg of [0, 255])
          assert.ok(
            Math.abs((channel / (span * span)) * a + bg * (1 - a) - (bg === 255 ? 255 : 255 * a)) <
              1e-6,
          );
      }
    }
}
const empty = new Uint8Array(64);
for (let i = 0; i < 64; i += 4) empty[i] = 244;
padCutoutCell(empty, 4);
assert.deepEqual(empty, new Uint8Array(64));
