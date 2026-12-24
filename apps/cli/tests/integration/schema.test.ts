import { commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';

import { renderSchema } from '../../src/docs/schema';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  inspectNativeSource,
  describeLanguage,
  type LanguageDescription,
} from '@ashfox/engine-core';
import { ASHFOX_UNIT_SUFFIXES } from '@ashfox/internal-contracts';

const run = (args: string[], status = 0): string => {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, status, result.stderr);
  return result.stdout;
};
const schema = async (args: string[], status = 0) => {
  const result = await commandOutput(['docs', 'schema', ...args], { timeout: 10000 });
  assert.equal(result.status, status, result.stderr);
  return result.stdout;
};
// These are the same complete fences compiled by the documentation tests.
const examples = {
  model: 'language/model',
  module: 'language/hooks',
  sound: 'language/sounds',
  sprite: 'language/sprites',
  structure: 'language/structures',
  vfx: 'guides/vfx',
  world: 'language/worlds',
};
const checkContext = (card: string, example: string) => {
  const bytes = Buffer.byteLength(card + example, 'utf8');
  assert.ok(bytes <= 16_000, `${bytes} bytes exceed the 16 KB context budget`);
};

const unfold = (keys: string) =>
  keys.replace(/(\w+_)\{([^}]+)\}(\??)/gu, (_, stem: string, tails: string, mark: string) =>
    tails.replace(/[^,]+/gu, `${stem}$&${mark}`).replaceAll(',', ', '),
  );

const language: LanguageDescription = describeLanguage();
const sdk = 'process.stdout.write(JSON.stringify(require("@ashfox/cli").describeLanguage()))';
assert.equal(run(['-e', sdk]), JSON.stringify(language));
assert.equal(run(['-e', sdk]), JSON.stringify(language));
void (async () => {
  const index = JSON.parse(await schema(['--json']));
  assert.equal(index.command, 'docs');
  assert.equal(index.result.schemaVersion, 1);
  assert.deepEqual(index.result.units, language.units);
  assert.deepEqual(
    index.result.declarations,
    language.declarations.map(({ id, doc }) => ({ id, doc })),
  );
  assert.deepEqual(
    Object.keys(index.result.suffixes).filter(Boolean).sort(),
    [...ASHFOX_UNIT_SUFFIXES].sort(),
  );
  assert.deepEqual(language.units.map((u) => u.id).sort(), [
    'model',
    'module',
    'sound',
    'sprite',
    'structure',
    'vfx',
    'world',
  ]);
  for (const unit of language.units) {
    const card = await schema(['--card', unit.id]);
    const page = resolve(__dirname, '../../../../docs', examples[unit.id] + '.md');
    const example = /^```ashfox\r?\n([\s\S]*?)^```/mu.exec(readFileSync(page, 'utf8'))?.[1];
    assert.ok(example, page);
    assert.match(example, /^ashfox 1\s/u);
    assert.equal(inspectNativeSource(example, 'example.ashfox').kind, unit.id);
    for (const version of ['0', '2', '10', '999999']) {
      const invalid = example.replace('ashfox 1', 'ashfox ' + version);
      assert.throws(
        () => inspectNativeSource(invalid, 'example.ashfox'),
        /(?:ashfox|expected) 1/iu,
      );
    }
    checkContext(card, example);
    const remaining = 16_000 - Buffer.byteLength(card + example);
    checkContext(card, example + ' '.repeat(remaining));
    const overflow = example + ' '.repeat(remaining) + 'é';
    assert.throws(() => checkContext(card, overflow), /16002 bytes/u);
    assert.ok(card.includes(unit.doc));
    assert.ok(Buffer.byteLength(card, 'utf8') <= 12000);
    for (const decl of language.declarations.filter((d) => d.kinds.includes(unit.id))) {
      const section = card.split(decl.id + ' — ' + decl.doc + '\n')[1]!.split('\n\n')[0]!;
      const fieldLine = unit.id === 'module' ? /^  (.+)$/gmu : /^  [^:]+: (.+)$/gmu;
      const shown = [...section.matchAll(fieldLine)].flatMap((m) => unfold(m[1]!).split(', '));
      const fields = Object.entries(decl.fields).map(([id, field]) =>
        field.optional ? id + '?' : id,
      );
      assert.deepEqual(shown.sort(), fields.sort(), decl.id);
    }
    // Enum values and record references can also contain declaration IDs.
    const headings = card.split('\n').filter((line) => /^[a-z][a-z0-9_]* — /u.test(line));
    assert.deepEqual(
      headings,
      language.declarations
        .filter((decl) => decl.kinds.includes(unit.id))
        .map((decl) => `${decl.id} — ${decl.doc}`),
    );
  }
  // Keep process coverage for both ends of the registry and exercise the same renderer throughout.
  for (const decl of language.declarations) {
    const output = renderSchema([decl.id, '--json']);
    if (decl === language.declarations[0] || decl === language.declarations.at(-1))
      assert.equal(await schema([decl.id, '--json']), output);
    assert.deepEqual(JSON.parse(output).result, { schemaVersion: 1, ...decl });
    assert.ok(Object.isFrozen(decl.fields));
  }
  const layer = language.declarations.find((d) => d.id === 'ambience_layer')!;
  assert.deepEqual(layer.parents, ['ambience_preset']);
  assert.deepEqual(language.declarations.find((d) => d.id === 'ambience_preset')?.children, [
    layer.id,
  ]);
  assert.deepEqual(layer.fields.weather.default, [0, 0]);
  for (const args of [
    [],
    ['--card'],
    ['--card', 'bad'],
    ['--card', 'world', '--json'],
    ['--json', '--json'],
    ['constructor', '--json'],
  ]) {
    const output = await schema(args, 2);
    if (args.includes('--json')) assert.equal(JSON.parse(output).ok, false);
  }
})();
