'use strict';
import { commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';
import * as path from 'node:path';

const root = path.resolve(__dirname, '../../../..');

// Error handling: invalid arguments, unknown namespace, invalid limit, duplicate/misplaced flags.
void (async () => {
  for (const badArgs of [
    ['library', 'search'],
    ['library', 'std', 'search'],
    ['library', 'stdd', 'search', 'biped', '--json'],
    ['library', 'std', 'search', 'biped', '--limit', '0', '--json'],
    ['library', 'std', 'search', 'biped', '--limit', 'abc', '--json'],
    ['library', 'std', 'search', 'biped', '--domain', 'model', '--domain', 'vfx', '--json'],
    ['library', 'std', 'search', 'biped', '--kind', 'rig', '--kind', 'hook', '--json'],
    ['library', 'std', 'search', 'biped', '--limit', '3', '--limit', '5', '--json'],
    ['library', 'std', 'search', 'biped', '--domain'],
    ['library', 'std', 'list', '--domain', 'model'],
    ['library', 'std', 'search', 'biped', '--force'],
    // Unsupported flags must be rejected even when their explicit value equals the default.
    ['library', 'list', '--to', 'assets/module'],
    ['library', 'list', '--to', 'custom/out'],
    ['library', 'std', 'list', '--to', 'assets/module'],
    ['library', 'std', 'list', '--to', 'custom/out'],
    ['library', 'std', 'show', 'model/rig/biped', '--to', 'assets/module'],
    ['library', 'std', 'catalog', '--to', 'assets/module'],
    ['library', 'search', 'biped', '--to', 'assets/module'],
    ['library', 'std', 'search', 'biped', '--to', 'assets/module'],
    ['library', 'list', '--workspace', 'docs/showcase/.ashfoxworkspace'],
    ['library', 'std', 'eject', 'model/rig/biped', '--workspace', 'docs/showcase/.ashfoxworkspace'],
    ['library', 'std', 'catalog', '--domain', 'model'],
  ]) {
    const bad = await commandOutput(badArgs, { cwd: root, timeout: 60000 });
    assert.equal(bad.status, 2, `Expected exit 2 for ${badArgs.join(' ')}, got ${bad.status}`);
  }

  // Repeated singleton flags must fail instead of silently overwriting earlier input.
  for (const [args, expectedFlag] of [
    [['library', 'std', 'eject', 'model/rig/biped', '--to', 'dir-a', '--to', 'dir-b'], '--to'],
    [
      [
        'library',
        'std',
        'eject',
        'model/rig/biped',
        '--to',
        'assets/module',
        '--to',
        'assets/module',
      ],
      '--to',
    ],
    [['library', 'std', 'list', '--json', '--json'], '--json'],
    [['library', 'std', 'eject', 'model/rig/biped', '--force', '--force'], '--force'],
  ] as const) {
    const dup = await commandOutput([...args], { cwd: root, timeout: 60000 });
    assert.equal(dup.status, 2, `Expected exit 2 for ${args.join(' ')}, got ${dup.status}`);
    assert.match(
      dup.stdout + dup.stderr,
      new RegExp(`Duplicate ${expectedFlag}`),
      `Expected Duplicate ${expectedFlag} error for ${args.join(' ')}, got: ${dup.stdout}${dup.stderr}`,
    );
  }

  // Catalog accepts repeatable --workspace flags and help surfaces every accepted library option.
  const repeatCatalog = await commandOutput(
    [
      'library',
      'std',
      'catalog',
      '--workspace',
      'docs/showcase/.ashfoxworkspace',
      '--workspace',
      'docs/showcase/.ashfoxworkspace',
      '--json',
    ],
    { cwd: root, timeout: 60000 },
  );
  assert.equal(repeatCatalog.status, 0, repeatCatalog.stderr);

  for (const helpArgs of [
    ['library', '--help'],
    ['help', 'library'],
  ]) {
    const help = await commandOutput(helpArgs, { cwd: root, timeout: 60000 });
    assert.equal(help.status, 0, `${helpArgs.join(' ')}: ${help.stderr}`);
    for (const expectedOpt of [
      '--json',
      '--domain <d>',
      '--kind <k>',
      '--limit <n>',
      '--workspace <path>',
      '--to <dir>',
      '--force',
    ]) {
      assert.ok(
        help.stdout.includes(expectedOpt),
        `Expected "${helpArgs.join(' ')}" output to include "${expectedOpt}", got:\n${help.stdout}`,
      );
    }
  }
})();
