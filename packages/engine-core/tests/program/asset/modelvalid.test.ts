import assert from 'node:assert/strict';

import { compileAssetWorkspaceEntry, validateProjectDocument } from '../../../src';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from './fixture';

const selector = Object.freeze({ packageName: 'wolf', entryName: 'wolf' });
const CUBE = 'size = (4u, 4u, 4u);';

const compile = (replacement: string) => {
  assert.ok(VALID_ASSET_SOURCE.includes(CUBE));
  const source = VALID_ASSET_SOURCE.replace(CUBE, replacement);
  const result = compileAssetWorkspaceEntry(validAssetWorkspace(source), selector);
  return { source, result };
};

const codesAt = (replacement: string, token: string) => {
  const { source, result } = compile(replacement);
  assert.equal(result.ok, false, replacement);
  if (result.ok) return [];
  const offset = source.indexOf(token);
  for (const item of result.diagnostics) {
    assert.equal(item.source?.path, 'wolf/main.ashfox');
    assert.ok(
      item.source &&
        item.source.start.offset <= offset &&
        item.source.end.offset >= offset + token.length,
      `${replacement}: ${item.code} must cover ${token}`,
    );
  }
  return result.diagnostics.map((item) => item.code);
};

// #R7-18: an invalid cube size reports the dedicated geometry-size diagnostic on the
// size property, with no cascading unused-chart or anonymous range error.
for (const size of ['(0u, 4u, 4u)', '(-4u, 4u, 4u)', '(2.5u, 4u, 4u)']) {
  assert.deepEqual(codesAt(`size = ${size};`, size), ['asset.geometry-size']);
}

// #R7-17: negative inflate that reverses or collapses the box is rejected at its span.
for (const inflate of ['-2u', '-3u']) {
  assert.deepEqual(codesAt(`${CUBE} inflate = ${inflate};`, `inflate = ${inflate}`), [
    'asset.geometry-inflate',
  ]);
}
const shrunk = compile(`${CUBE} inflate = -1.5u;`).result;
assert.equal(shrunk.ok, true, 'inflate below half the extent stays a valid box');

// The scene validator applies the same inflated-extent rule to canonical documents.
if (shrunk.ok) {
  assert.equal(validateProjectDocument(shrunk.model).valid, true);
  const cubeId = Object.keys(shrunk.model.scene.nodes).find(
    (id) => shrunk.model.scene.nodes[id]!.kind === 'cube',
  )!;
  const cube = shrunk.model.scene.nodes[cubeId]!;
  const inverted = {
    ...shrunk.model,
    scene: {
      ...shrunk.model.scene,
      nodes: { ...shrunk.model.scene.nodes, [cubeId]: { ...cube, inflate: -2.5 } },
    },
  };
  const verdict = validateProjectDocument(inverted);
  assert.equal(verdict.valid, false);
  assert.ok(
    JSON.stringify(verdict).includes('cube.invalid_inflate'),
    'an inside-out inflated cube must be a validation error',
  );
}
