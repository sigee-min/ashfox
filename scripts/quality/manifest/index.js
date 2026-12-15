'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const validateDevelopmentManifest = (value) => {
  const text = (v) => typeof v === 'string' && v.trim().length > 0;
  const positive = (v) => Number.isSafeInteger(v) && v > 0;
  const list = (v) => Array.isArray(v) && v.every(text);
  const names = (v) => list(v) && v.length > 0;
  const fields = (obj, keys, valid) => {
    for (const key of keys.split(' ')) assert(valid(obj?.[key]), 'Invalid manifest field ' + key);
  };
  const rows = (group, key) => {
    const entries = group?.[key];
    assert(Array.isArray(entries) && entries.length, 'Expected nonempty ' + key);
    return entries;
  };
  const { engineering, workflow, versioning, quality, architecture, ...extra } = value ?? {};
  assert.deepEqual(Object.keys(extra), [], 'Unexpected manifest fields: ' + Object.keys(extra));
  const style = engineering?.style;
  fields(style, 'printWidth indentSpaces', positive);
  assert.equal(style.formatter, 'prettier', 'Invalid style.formatter');
  assert.equal(style.quotes, 'single', 'Invalid style.quotes');
  assert.equal(style.semicolons, 'required', 'Invalid style.semicolons');
  fields(workflow?.commits, 'format subject', text);
  fields(workflow.commits, 'types', names);
  fields(versioning?.product, 'scheme', (v) => v === 'semver');
  fields(versioning.product, 'sourceOfTruth', text);
  fields(versioning.product, 'synchronizedFiles', names);
  fields(quality, 'maxFunctionLines', positive);
  fields(quality.complexity, 'maxNestingDepth maxCognitiveComplexity', positive);
  fields(quality.complexity, 'scopes', names);
  fields(quality.ownerLayout, 'contractFile testFileSuffix testFileExtension', text);
  for (const rule of rows(quality, 'forbiddenSourcePatterns')) {
    fields(rule, 'id', text);
    fields(rule, 'scope', names);
    fields(rule, 'allowedPaths', list);
  }
  fields(architecture, 'workspaceSourceScopes', names);
  fields(architecture.workspacePolicy, 'required', names);
  for (const policy of rows(architecture, 'packageDependencyPolicies')) {
    fields(policy, 'workspace', text);
    fields(policy, 'values', names);
    const sections = [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ];
    fields(policy, 'sections', (v) => names(v) && v.every((key) => sections.includes(key)));
    fields(policy, 'mode', (v) => ['allow-only', 'deny-prefixes'].includes(v));
  }
  for (const boundary of rows(architecture, 'sourceImportBoundaries')) {
    fields(boundary, 'source', text);
    fields(boundary, 'allowedExternalImports', list);
    fields(boundary, 'extensions forbiddenExternalPrefixes', names);
    fields(boundary, 'forbiddenExternalPackageRoots forbiddenRelativeTargets', names);
  }
  for (const edge of rows(architecture, 'forbiddenDependencies')) {
    fields(edge, 'source', text);
    fields(edge, 'targets', names);
  }
  return value;
};

const readDevelopmentManifest = (root) =>
  validateDevelopmentManifest(
    JSON.parse(
      fs.readFileSync(path.join(root, 'scripts/config/development-manifest.json'), 'utf8'),
    ),
  );

if (require.main === module) readDevelopmentManifest(path.resolve(__dirname, '../../..'));
module.exports = { readDevelopmentManifest, validateDevelopmentManifest };
