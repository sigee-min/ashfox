import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { decodePngBytesRgba, virtualLibraryLogicalPath, type DirectoryFile } from '../../src';
import { compileDirectorySprite } from '../../src/compiler/directory/sprite';
import type { SpriteProduct } from '../../src/compiler/sprite/contract';
import type { FloraCellId } from '../../src/compiler/world/flora/contract';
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
const verifyShowcaseSpritesMatchDefaults = (defaultAtlas: Uint8Array): void => {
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
  const atlasFromFilesA = buildFloraAtlasPng(compiledFlora);
  const atlasFromFilesB = buildFloraAtlasPng(compiledFlora);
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

const defaultAtlas = buildFloraAtlasPng();
const floraImg = decodePngRgba(defaultAtlas);
verifyAtlasCoverage(floraImg);
verifyShowcaseSpritesMatchDefaults(defaultAtlas);
verifyCellPacking(floraImg);
console.log('floraatlas: deterministic native 64x64 flora atlas packing and gutters verified');
