'use strict';

const assert = require('node:assert/strict');
const { assertMediaFresh, assertWorkspaceDerived, staleMediaReasons } = require('./freshness');

const entry = (productHash) => ({
  entryName: 'griffin_boss',
  productHash,
  closureHash: 'sha256:closure',
  artifact: 'griffin-build-replay.gif',
  artifactSha256: 'sha256:gif',
  poster: 'griffin-poster.png',
  posterSha256: 'sha256:png',
  video: { artifact: 'griffin-build-replay.mp4', sha256: 'sha256:mp4' },
  motions: [{ name: 'idle', artifact: 'griffin-idle.mp4', sha256: 'sha256:idle' }],
});
const descriptor = (productHash, fingerprint = 'sha256:renderer') => ({
  capture: { fingerprint },
  entries: [entry(productHash)],
});

const sealed = descriptor('sha256:product-a');
assert.deepEqual(staleMediaReasons(sealed, sealed), [], 'unchanged inputs are fresh');
const sourceOnly = { ...sealed, entries: [{ ...entry('sha256:product-a'), closureHash: 'x' }] };
assert.doesNotThrow(
  () => assertMediaFresh(sealed, sourceOnly),
  'a source edit that keeps the product bytes may reseal without recapture',
);
assert.throws(
  () => assertMediaFresh(sealed, descriptor('sha256:product-b')),
  /productHash sha256:product-a -> sha256:product-b[\s\S]*npm run showcase:capture/,
  'a new productHash over the same media demands a recapture, not a re-hash',
);
assert.throws(
  () => assertMediaFresh(sealed, descriptor('sha256:product-a', 'sha256:renderer-2')),
  /capture fingerprint/,
  'a renderer change demands a recapture',
);
const swapped = descriptor('sha256:product-a');
swapped.entries[0].posterSha256 = 'sha256:other';
assert.throws(
  () => assertMediaFresh(sealed, swapped),
  /media files differ/,
  'media replaced outside capture.js cannot be resealed',
);
assert.throws(() => assertMediaFresh(null, sealed), /no sealed showcase descriptor/);

const repo = {
  'showcase/assets/models/red_fox.ashfox': 'model red_fox {}',
  'library/std/model/rig/quadruped.ashfox': 'rig',
};
const read = (repoPath) => repo[repoPath] ?? null;
const derived = [
  { path: 'assets/models/red_fox.ashfox', source: 'model red_fox {}' },
  { path: 'library/std/model/rig/quadruped.ashfox', source: 'rig' },
];
assert.doesNotThrow(() => assertWorkspaceDerived(derived, read), 'derived workspace is fresh');
assert.throws(
  () => assertWorkspaceDerived([{ ...derived[0], source: 'model red_fox { old }' }], read),
  /workspace is stale against its sources:\n {2}assets\/models\/red_fox\.ashfox[\s\S]*showcase:capture/,
  'a showcase source edit without recapture fails instead of sealing the old workspace',
);
assert.throws(
  () => assertWorkspaceDerived([{ path: 'library/std/gone.ashfox', source: 'x' }], read),
  /library\/std\/gone\.ashfox/,
  'a workspace file without a repository source is stale',
);

console.log('showcase media freshness contract ok');
