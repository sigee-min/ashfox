import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { runBuildCommand } from '../../src/commands/build';
import { checkObservation } from '../../src/observe/worker';
import { readObservationFileSnapshot } from '../../src/observe/prepare';
import { verifyCurrent } from '@ashfox/asset-build';
import { runCli, runJson } from './support/clispawn';

const ROOT = path.resolve(__dirname, '../../../..');
const CLI_DIST = path.join(__dirname, '../../dist/ashfox.cjs');

const matchText = (source: string, pattern: RegExp): RegExpMatchArray => {
  const match = source.match(pattern);
  assert.ok(match, 'Document contains the expected complete example');
  return match;
};

const cli = (command: string, input: string) => {
  const json = runJson(command, input);
  assert.equal(json.command, command);
  assert.equal(json.ok, true);
  return json.result;
};

const build = async (entry: string, signal: AbortSignal) => {
  const stdout = mock.method(process.stdout, 'write', () => true);
  try {
    await runBuildCommand(['build', entry], CLI_DIST, signal);
    assert.equal(stdout.mock.callCount(), 1);
    const json = JSON.parse(String(stdout.mock.calls[0]!.arguments[0]));
    assert.equal(json.ok, true);
    return json.result;
  } finally {
    stdout.mock.restore();
  }
};

const verify = async (entry: string, output: string, built: boolean) => {
  const signal = new AbortController().signal;
  try {
    const source = built
      ? cli('check', entry)
      : (await checkObservation(readObservationFileSnapshot(entry), undefined, signal)).value;
    assert.ok(source);
    const bundle = built ? cli('build', entry) : await build(entry, signal);
    const verified = built ? cli('check', output) : verifyCurrent(output);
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
  fs.mkdirSync(path.join(folder, 'assets/sprites'), { recursive: true });
  fs.mkdirSync(path.join(folder, 'assets/module'), { recursive: true });
  fs.writeFileSync(
    path.join(folder, 'assets/module/shared.ashfox'),
    `ashfox 1
module shared {
  export material red_skin { ramp { mode = auto; base = #c94040; preset = organic; } }
  export material bark_wood { ramp { mode = auto; base = #734b34; preset = wood; } }
  export material glint_gold { ramp { mode = auto; base = #fff5e6; preset = warm; } }
  export mask stem {
    width = 16px; height = 20px;
    capsule body { from = (8px, 16px); to = (11px, 3px); radius = 3.2px; r2 = 2.5px; }
  }
}
`,
  );
  fs.writeFileSync(
    path.join(folder, 'assets/sprites/apple.ashfox'),
    `ashfox 1
sprite apple {
  import "../module/shared.ashfox" as shared;
  profile = item;
  canvas = (128px, 128px);
  ellipse body {
    cx = 64px; cy = 72px; rx = 38px; ry = 34px;
    material = shared.red_skin;
    shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; }
    grain soft { amount = 1; seed = 23; }
  }
  part stem_top { mask = shared.stem; material = shared.bark_wood; at = (56px, 24px); shade { form = cylinder; light = top_left; contrast = 2; axis = [(4px, 0px), (12px, 20px)]; } }
  star shine { cx = 48px; cy = 54px; outer_r = 10px; inner_r = 3px; points = 4; material = shared.glint_gold; shade { form = flat; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}
`,
  );
  const entry = path.join(folder, '.ashfoxworkspace');
  fs.writeFileSync(entry, JSON.stringify(config));
  const output = path.join(folder, 'build');
  await verify(entry, output, true);
  return output;
};

const rejects = (input: string, code: string) => {
  const child = runCli('check', input);
  assert.ok(child.status !== null && child.status !== 0, input);
  const result = JSON.parse(child.stdout);
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, code, input);
};

const run = async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-doc-examples-'));
  try {
    await waitForMeshoptEncoder();
    await examples(temp);
    const output = await workspace(temp);
    fs.writeFileSync(path.join(output, 'current.json'), '{}');
    rejects(output, 'output.integrity');
    const broken = path.join(temp, 'broken.ashfox');
    fs.writeFileSync(broken, 'ashfox 1 sprite broken {');
    rejects(broken, 'sprite.syntax');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
void run();
