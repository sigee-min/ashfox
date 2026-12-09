import assert from 'node:assert/strict';
import { compileAssetWorkspaceEntry } from '../../../src';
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
