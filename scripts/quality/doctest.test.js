'use strict';

const assert = require('node:assert/strict');
const { register } = require('../tests/tsRegister');
const { extractAshfoxBlocks, loadStdFilesFromDisk, verifyBlocks } = require('./doctest');

register({
  transpileOnly: true,
  compilerOptions: { module: 'CommonJS', moduleResolution: 'Node' },
});
const engine = require('@ashfox/engine-core');

const VALID_SPRITE = [
  'ashfox 1',
  'sprite dot {',
  '  profile = item;',
  '  canvas = (128px, 128px);',
  '  export resource gold : material { ramp = [#29172d,#844132,#e2ac48,#fff3ac]; }',
  '  rect gem { at = (40px,48px); size = (48px,32px); material = gold; tone = 2; top = 3; shadow = 1; }',
  '  dot sparkle { at = (56px,52px); material = gold; tone = 3; outline = off; intent = highlight; }',
  '}',
].join('\n');

const INVALID_SPRITE = ['ashfox 1', 'sprite broken {', '  canvs = (128px, 128px);', '}'].join('\n');

const sampleMarkdown = [
  '# Demo',
  '',
  '```sh',
  'echo "ignored"',
  '```',
  '',
  '```ashfox',
  VALID_SPRITE,
  '```',
  '',
  '```ashfox invalid',
  INVALID_SPRITE,
  '```',
  '',
].join('\n');

const extracted = extractAshfoxBlocks(sampleMarkdown, 'docs/demo.md');
assert.equal(extracted.length, 2);
assert.equal(extracted[0].expectInvalid, false);
assert.equal(extracted[1].expectInvalid, true);
assert.deepEqual(verifyBlocks(extracted, engine, []), []);

const unexpectedPass = extractAshfoxBlocks(
  ['```ashfox invalid', VALID_SPRITE, '```'].join('\n'),
  'docs/bad.md',
);
assert.equal(verifyBlocks(unexpectedPass, engine, []).length, 1);

const unexpectedFail = extractAshfoxBlocks(
  ['```ashfox', INVALID_SPRITE, '```'].join('\n'),
  'docs/fail.md',
);
assert.equal(verifyBlocks(unexpectedFail, engine, []).length, 1);

// Module blocks compile through the workspace parser, so the documented optional
// hook field (`field name? : type;`) must parse and a malformed field must fail.
const moduleBlock = (field) =>
  [
    '```ashfox',
    'ashfox 1',
    'module rules {',
    '  export schema Loot : anchor {',
    `    ${field}`,
    '  }',
    '}',
    '```',
  ].join('\n');
const stdFiles = loadStdFilesFromDisk();
assert.deepEqual(
  verifyBlocks(
    extractAshfoxBlocks(moduleBlock('field prefab? : asset;'), 'docs/m.md'),
    engine,
    stdFiles,
  ),
  [],
);
assert.equal(
  verifyBlocks(
    extractAshfoxBlocks(moduleBlock('field prefab ! : asset;'), 'docs/m.md'),
    engine,
    stdFiles,
  ).length,
  1,
);

const language = engine.describeLanguage();
const { updateTables, verifyTables } = require('../docs/language');
verifyTables(language);
const changed = structuredClone(language);
Object.values(changed.declarations[0].fields)[0].doc += ' changed';
assert.throws(() => verifyTables(changed), /stale/);
assert.throws(() => updateTables('missing', language), /markers/);

console.log('ashfox doctest unit tests ok');
