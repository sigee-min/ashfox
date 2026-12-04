'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DIGEST_MODULE,
  computeCompilerDigest,
  renderDigestModule,
} = require('./compilerFingerprint');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-fingerprint-'));
try {
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write('packages/engine-core/src/export/glb.ts', 'export const a = 1;\n');
  write(DIGEST_MODULE, renderDigestModule('sha256:old'));
  const before = computeCompilerDigest(root);
  assert.match(before, /^sha256:[0-9a-f]{64}$/u);

  write(DIGEST_MODULE, renderDigestModule(before));
  assert.equal(computeCompilerDigest(root), before, 'the digest module never digests itself');

  write('packages/engine-core/src/export/glb.ts', 'export const a = 2;\n');
  const edited = computeCompilerDigest(root);
  assert.notEqual(edited, before, 'any compiler source edit moves the fingerprint');

  write('packages/engine-core/src/export/notes.md', 'docs');
  assert.equal(computeCompilerDigest(root), edited, 'only TypeScript sources are digested');

  write('packages/engine-core/src/export/uv.ts', 'export const b = 1;\n');
  assert.notEqual(
    computeCompilerDigest(root),
    edited,
    'a new compiler source moves the fingerprint',
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('ashfox compiler fingerprint tests ok');
