'use strict';
const assert = require('node:assert/strict');
const { readDevelopmentManifest, validateDevelopmentManifest } = require('./index');
const manifest = readDevelopmentManifest(require('node:path').resolve(__dirname, '../../..'));
assert.equal(validateDevelopmentManifest(manifest), manifest);
assert.throws(() => validateDevelopmentManifest({ ...manifest, extra: true }), /extra/);
for (const [path, invalid] of [
  ['engineering.style.printWidth', 0],
  ['engineering.style.quotes', 'invalid'],
  ['workflow.commits.types', []],
  ['versioning.product.synchronizedFiles', ['']],
  ['quality.maxFunctionLines', 2.5],
  ['quality.complexity.scopes', 'apps'],
  ['quality.complexity.maxNestingDepth', undefined],
  ['quality.ownerLayout.testFileSuffix', null],
  ['quality.forbiddenSourcePatterns.0.allowedPaths', [false]],
  ['architecture.workspaceSourceScopes', []],
  ['architecture.workspacePolicy.required', null],
  ['architecture.packageDependencyPolicies.0.sections', ['typo']],
  ['architecture.packageDependencyPolicies.0.mode', 'unknown'],
  ['architecture.sourceImportBoundaries.1.extensions', []],
  ['architecture.forbiddenDependencies.0.targets', [null]],
  ['architecture.forbiddenDependencies', []],
]) {
  const copy = structuredClone(manifest);
  const keys = path.split('.');
  const key = keys.pop();
  keys.reduce((obj, field) => obj[field], copy)[key] = invalid;
  assert.throws(
    () => validateDevelopmentManifest(copy),
    (error) => error.message.includes(key),
    path,
  );
}
assert.throws(() => validateDevelopmentManifest({ ...manifest, workflow: null }), /format/);
require('./inventory');
