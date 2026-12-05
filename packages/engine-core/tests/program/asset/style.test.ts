import assert from 'node:assert/strict';
import { compileAssetWorkspaceEntry } from '../../../src/compiler/program/asset/compile';
import { validAssetWorkspace } from './fixture';

const selector = Object.freeze({ packageName: 'wolf', entryName: 'wolf' });
const first = compileAssetWorkspaceEntry(validAssetWorkspace(), selector);
const second = compileAssetWorkspaceEntry(validAssetWorkspace(), selector);
assert.equal(
  first.ok,
  true,
  first.ok ? '' : first.diagnostics.map((item) => item.message).join('\n'),
);
assert.equal(
  second.ok,
  true,
  second.ok ? '' : second.diagnostics.map((item) => item.message).join('\n'),
);
if (first.ok && second.ok) {
  assert.equal(
    first.build.productHash,
    second.build.productHash,
    'identical workspace sources must compile to byte-identical product hashes',
  );
}

const baseWorkspace = validAssetWorkspace();
const stale = {
  ...baseWorkspace,
  lock: {
    ...baseWorkspace.lock,
    compilerFingerprint: 'ashfox-asset-compiler:workspace+typed-hir+instantiation+canonical:v1',
  },
};
const rejected = compileAssetWorkspaceEntry(stale, selector);
assert.equal(
  rejected.ok,
  false,
  'The previous compiler lock must not be accepted by a compatibility path',
);
