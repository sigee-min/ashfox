import {
  APPLE_SHARED_MODULE,
  APPLE_SPRITE_SOURCE,
  commandOutput,
  REPO_ROOT,
  runJson,
  withTempDir,
  writeFiles,
} from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { waitForMeshoptEncoder } from '@ashfox/engine-core';

import { checkObservation } from '../../src/observe/worker';
import { readObservationFileSnapshot } from '../../src/observe/prepare';
import { verifyCurrent } from '@ashfox/asset-build';

const ROOT = REPO_ROOT;

const matchText = (source: string, pattern: RegExp): RegExpMatchArray => {
  const match = source.match(pattern);
  assert.ok(match, 'Document contains the expected complete example');
  return match;
};

const cli = async (command: string, input: string) => {
  const json = await runJson(command, input);
  assert.equal(json.command, command);
  assert.equal(json.ok, true);
  return json.result;
};

const verify = async (entry: string, output: string, built: boolean) => {
  const signal = new AbortController().signal;
  try {
    const source = built
      ? await cli('check', entry)
      : (await checkObservation(readObservationFileSnapshot(entry), undefined, signal)).value;
    assert.ok(source);
    const bundle = await cli('build', entry);
    const verified = built ? await cli('check', output) : verifyCurrent(output);
    assert.match(bundle.bundleHash, /^[a-f0-9]{64}$/);
    assert.equal(verified.bundleHash, bundle.bundleHash);
  } catch (cause) {
    throw new Error('Documentation example failed at ' + entry, { cause });
  }
};

const standalone = (folder: string, source: string, built = false) => {
  const id = matchText(source, /(?:sprite|sound|model|structure|world) (\w+) \{/)[1]!;
  fs.mkdirSync(folder);
  const entry = path.join(folder, 'example.ashfox');
  fs.writeFileSync(entry, source);
  return verify(entry, path.join(folder, 'dist', id, 'build'), built);
};

const examples = async (temp: string) => {
  for (const guide of ['sprites', 'sounds', 'precision-modeling']) {
    const markdown = fs.readFileSync(path.join(ROOT, 'docs/guides', guide + '.md'), 'utf8');
    const source = matchText(markdown, /```(?:ashfox|text)\n(ashfox 1\n[\s\S]*?)```/)[1]!;
    await standalone(path.join(temp, guide), source, guide === 'sprites');
  }
  const language = path.join(ROOT, 'docs/language');
  for (const file of fs.readdirSync(language).filter((name) => name.endsWith('.md'))) {
    const markdown = fs.readFileSync(path.join(language, file), 'utf8');
    const snippets = markdown.matchAll(/```ashfox\n([\s\S]*?)```/g);
    for (const [index, match] of [...snippets].entries()) {
      // Module snippets belong to the probe workspace in doctest.
      if (/^\s*module\s+\w+\s*\{/m.test(match[1]!)) continue;
      await standalone(path.join(temp, file + '-' + index), match[1]!);
    }
  }
};

const workspace = async (temp: string) => {
  const markdown = fs.readFileSync(path.join(ROOT, 'docs/guides/workspace.md'), 'utf8');
  const config = JSON.parse(String(matchText(markdown, /```json\n([\s\S]*?)```/)[1]));
  const folder = path.join(temp, 'workspace');
  writeFiles(folder, {
    'assets/module/shared.ashfox': APPLE_SHARED_MODULE,
    'assets/sprites/apple.ashfox': APPLE_SPRITE_SOURCE,
    '.ashfoxworkspace': JSON.stringify(config),
  });
  const entry = path.join(folder, '.ashfoxworkspace');
  const output = path.join(folder, 'build');
  await verify(entry, output, true);
  return output;
};

const rejects = async (input: string, code: string) => {
  const child = await commandOutput(['check', input], { timeout: 300000 });
  assert.ok(child.status !== null && child.status !== 0, input);
  const result = JSON.parse(child.stdout);
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, code, input);
};

void withTempDir('ashfox-doc-examples-', async (temp) => {
  await waitForMeshoptEncoder();
  await examples(temp);
  const output = await workspace(temp);
  fs.writeFileSync(path.join(output, 'current.json'), '{}');
  await rejects(output, 'output.integrity');
  const broken = path.join(temp, 'broken.ashfox');
  fs.writeFileSync(broken, 'ashfox 1 sprite broken {');
  await rejects(broken, 'sprite.syntax');
});
