import assert from 'node:assert/strict';
import { compileAssetWorkspaceEntry } from '../../../src';
import { AUTO_ATLAS_GUTTER_PX } from '../../../src/textures/atlas/contract';
import { TEXTURE_MAX_RESOLUTION } from '../../../src/textures/limits';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from './fixture';

const compileAtlas = (width: number, height: number) => {
  const dimensions = `(${width}px, ${height}px)`;
  const source = VALID_ASSET_SOURCE.replace('atlas = (16px, 8px);', `atlas = ${dimensions};`);
  const result = compileAssetWorkspaceEntry(validAssetWorkspace(source), {
    packageName: 'wolf',
    entryName: 'wolf',
  });
  return { source, dimensions, result };
};

const max = TEXTURE_MAX_RESOLUTION;
for (const [width, height] of [
  [max + 1, 8],
  [16, max + 1],
] as const) {
  const { source, dimensions, result } = compileAtlas(width, height);
  assert.ok(!result.ok, 'An oversized atlas must fail compilation');
  const diagnostic = result.diagnostics.find(({ code }) => code === 'asset.texture.invalid-atlas');
  assert.ok(diagnostic?.source, JSON.stringify(result.diagnostics));
  assert.equal(diagnostic.source.path, 'wolf/main.ashfox');
  assert.equal(diagnostic.source.start.offset, source.indexOf(dimensions) + 1);
}

for (const [width, height] of [
  [16, 8],
  [max, 8],
  [16, max],
] as const) {
  const { result } = compileAtlas(width, height);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const [texture] = Object.values(result.model.textures);
  assert.ok(texture);
  assert.equal(texture.width, width);
  assert.equal(texture.height, height);
}

const compileRibbon = (width: number, origin: number | null, contractWidth = width) => {
  const source = VALID_ASSET_SOURCE.replaceAll(
    'chart body { layout = box',
    'chart ribbon { layout = flat',
  )
    .replace('size = (16px, 8px);', `size = (${contractWidth}px, 8px);`)
    .replace('atlas = (16px, 8px);', origin === null ? '' : `atlas = (${max}px, 8px);`)
    .replace('at = (0px, 0px);', origin === null ? '' : `at = (${origin}px, 0px);`)
    .replace('cube torso', 'plane auroraRibbon')
    .replace(
      'size = (4u, 4u, 4u);',
      `size = (${width}u, 8u); u_axis = (1u, 0u, 0u); v_axis = (0u, 1u, 0u);`,
    )
    .replace('skin.body', 'skin.ribbon');
  return compileAssetWorkspaceEntry(validAssetWorkspace(source), {
    packageName: 'wolf',
    entryName: 'wolf',
  });
};

const paddedWidth = max - 2 * Math.ceil(AUTO_ATLAS_GUTTER_PX / 2);
for (const [width, origin] of [
  [max, 0],
  [paddedWidth, null],
] as const) {
  const result = compileRibbon(width, origin);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  assert.equal(Object.values(result.model.textures)[0]!.width, max);
}

const assertRibbonError = (result: ReturnType<typeof compileRibbon>, code: string) => {
  assert.ok(!result.ok);
  assert.ok(
    result.diagnostics.some((entry) => entry.code === code),
    JSON.stringify(result.diagnostics),
  );
};

assertRibbonError(compileRibbon(max, 1), 'asset.texture.out-of-bounds');
assertRibbonError(compileRibbon(paddedWidth + 1, null), 'asset.texture.out-of-bounds');
assertRibbonError(compileRibbon(max + 1, 0, max), 'asset.value.out-of-range');
assertRibbonError(compileRibbon(max, 0, max + 1), 'asset.texture.invalid-contract');
