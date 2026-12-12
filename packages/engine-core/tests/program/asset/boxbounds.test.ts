import assert from 'node:assert/strict';

import { compileAssetWorkspaceEntry } from '../../../src';
import { ASSET_EXACT_INTEGER_BITS } from '../../../src/compiler/program/asset/value/contract';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from './fixture';

const selector = { packageName: 'wolf', entryName: 'wolf' };
const maxExact = (1n << BigInt(ASSET_EXACT_INTEGER_BITS)) - 1n;

for (const kind of ['cube', 'taper', 'wedge']) {
  const extra =
    kind === 'taper'
      ? 'top_scale = (0.5, 0.5); axis = y;'
      : kind === 'wedge'
        ? 'slope = north;'
        : '';
  const source = VALID_ASSET_SOURCE.replace('cube torso {', `${kind} torso { ${extra}`);
  const origin = 'origin = (-2u, 0u, -2u);';
  const size = 'size = (4u, 4u, 4u);';
  const check = (original: string, replacement: string, code: string, owner = replacement) => {
    const input = source.replace(original, replacement);
    assert.notEqual(input, source);
    const result = compileAssetWorkspaceEntry(validAssetWorkspace(input), selector);
    assert.equal(result.ok, false, `${kind} ${replacement}`);
    if (result.ok) return;
    assert.deepEqual(
      result.diagnostics.map((item) => item.code),
      [code],
      JSON.stringify(result.diagnostics),
    );
    const location = result.diagnostics[0]!.source;
    assert.equal(location?.path, 'wolf/main.ashfox');
    assert.equal(location?.start.offset, input.indexOf(owner), `${kind} ${replacement}`);
  };

  check(origin, 'origin = (9007199254740991u, 0u, 0u);', 'asset.value.unsafe-number', size);
  check(origin, 'origin = (-9007199254740992u, 0u, 0u);', 'asset.value.unsafe-number');
  check(origin, `origin = (${maxExact}u, 0u, 0u);`, 'asset.geometry-size', size);
  check(size, 'size = (4u, 0u, 4u);', 'asset.geometry-size');
  check(size, 'size = (4u, 2.5u, 4u);', 'asset.geometry-size');
  for (const amount of ['-2u', '-3u']) {
    const inflate = `inflate = ${amount};`;
    check(size, `${size} ${inflate}`, 'asset.geometry-inflate', inflate);
  }
  for (const inflation of ['', 'inflate = -1.5u;']) {
    const valid = source.replace(size, `${size} ${inflation}`);
    assert.equal(compileAssetWorkspaceEntry(validAssetWorkspace(valid), selector).ok, true, kind);
  }
}
