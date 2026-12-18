'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  pkgSpec,
  REPO_ROOT,
  runCliBin,
  showcaseSource,
  withTempDir,
  writeFiles,
} from './support/observecheck';

const rootOptions = { cwd: REPO_ROOT, timeout: 60000 };
const CANONICAL_TOPICS = [
  'agent',
  'grammar',
  'model',
  'rig',
  'surface',
  'animation',
  'vfx',
  'sprite',
  'sound',
  'structure',
  'world',
  'hooks',
  'sdk',
] as const;

const libraryJson = (args: readonly string[], cwd = REPO_ROOT) => {
  const res = runCliBin(['library', ...args, '--json'], {
    cwd,
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.format, 'ashfox-cli-result');
  assert.equal(parsed.command, 'library');
  assert.equal(parsed.ok, true);
  return parsed.result;
};

const run = async (): Promise<void> => {
  // 1. `ashfox docs` index, topic parity (text vs JSON), unknown topic error (via built CLI binary).
  const textIndex = runCliBin(['docs'], rootOptions);
  const jsonIndex = runCliBin(['docs', '--json'], rootOptions);
  const textTopic = runCliBin(['docs', 'grammar'], rootOptions);
  const jsonTopic = runCliBin(['docs', 'grammar', '--json'], rootOptions);
  const badTopic = runCliBin(['docs', 'no-such-topic', '--json'], rootOptions);
  assert.equal(textIndex.status, 0, textIndex.stderr);
  for (const topic of CANONICAL_TOPICS) assert.ok(textIndex.stdout.includes(topic), topic);
  const indexEnv = JSON.parse(jsonIndex.stdout);
  assert.deepEqual(
    indexEnv.result.topics.map((t: { topic: string }) => t.topic),
    [...CANONICAL_TOPICS],
  );
  const topicEnv = JSON.parse(jsonTopic.stdout);
  assert.equal(topicEnv.result.markdown.trim(), textTopic.stdout.trim());
  assert.equal(badTopic.status, 2);
  assert.equal(JSON.parse(badTopic.stdout).diagnostics[0].code, 'docs.unknown-topic');

  // 2. `ashfox library` list / search / show contracts (std + workspace packages).
  const stdList = await libraryJson(['list']);
  assert.ok(stdList.namespaces.some((n: { namespace: string }) => n.namespace === 'std'));
  const search = await libraryJson(['search', 'palettes', '--domain', 'vfx']);
  assert.ok(Array.isArray(search.matches) && search.matches.length > 0);
  const shown = await libraryJson(['std', 'show', 'vfx/palettes']);
  assert.equal(shown.specifier, 'std/vfx/palettes');
  assert.ok(Array.isArray(shown.exports) && shown.exports.length > 0);

  const badShow = runCliBin(['library', 'std', 'show', 'no_such_module', '--json'], rootOptions);
  assert.equal(badShow.status, 2);
  assert.equal(JSON.parse(badShow.stdout).ok, false);

  // 3. Workspace library catalog + standalone check with std import.
  await withTempDir('ashfox-libdocs-', async (dir) => {
    writeFiles(dir, {
      '.ashfoxworkspace': JSON.stringify({
        format: 'ashfox-workspace',
        version: 1,
        name: 'lib_probe',
        packages: [
          pkgSpec({
            name: 'vfx',
            root: 'assets/vfx',
            entries: ['spore_bloom'],
            modules: [],
          }),
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'dist/build' },
        exports: [],
      }),
      'assets/vfx/spore_bloom.ashfox': showcaseSource('vfx/spore_bloom.ashfox'),
    });
    const wsCatalog = libraryJson(
      ['std', 'catalog', '--workspace', path.join(dir, '.ashfoxworkspace')],
      dir,
    );
    assert.ok(
      wsCatalog.modules.some((m: { specifier: string }) => m.specifier === 'std/vfx/palettes'),
    );

    const check = runCliBin(['check', 'assets/vfx/spore_bloom.ashfox', '--json'], { cwd: dir });
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.equal(JSON.parse(check.stdout).ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'dist')), false);
  });

  console.log('CLI docs and library contracts ok');
};

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
