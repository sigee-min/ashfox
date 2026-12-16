import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { suggestClosest } from '@ashfox/internal-contracts';
import type { SourceFailure } from '../../src';
import { compileEntries } from '../support/camera';

type Entry = { folder: string; name: string; source: string };
const compile = (entry: Entry) => compileEntries([entry], new Map());

const corpus: Entry[] = [];
function mistakes(folder: string, name: string, changes: [string, string][]) {
  const source = readFileSync(
    resolve(__dirname, '../../../../docs/showcase/assets', folder, name + '.ashfox'),
    'utf8',
  );
  assert.ok(compile({ folder, name, source }).ok, name);
  const add = (broken: string) => {
    assert.notEqual(broken, source);
    corpus.push({ folder, name, source: broken });
  };
  for (const [from, to] of changes) add(source.replace(from, to));
  // Mutate each distinct assignment key once per error pattern, including nested blocks.
  const keys = new Set(Array.from(source.matchAll(/\b([a-z_]{4,}) =/gu), (m) => m[1]!));
  for (const key of keys) {
    const field = new RegExp('\\b' + key + '(?= =)', 'u');
    add(source.replace(field, key.slice(0, -1)));
    add(source.replace(field, key[1]! + key[0]! + key.slice(2)));
  }
}

mistakes('sounds', 'glass_chime', [
  ['pitch = 786hz;', ''],
  ['duration = 1.9s;', ''],
  ['voice rim', 'voices rim'],
  ['seq phrase', 'sequence phrase'],
  ['786hz', '786s'],
  ['10900hz', '10900ms'],
  ['9db', '9hz'],
  ['1.9s', '1.9hz'],
  ['pitch = 786hz', 'pich = 786s'],
]);
mistakes('sprites', 'column_basalt', [
  ['profile = tile;', ''],
  ['cells = 4;', ''],
  ['128px', '128u'],
  ['edge_width = 4px', 'edge_width = 4b'],
  ['canvas = (128px', 'canvs = (128u'],
]);
mistakes('vfx', 'sand_eddy', [
  ['core = #ffe9ac;', ''],
  ['time = 0s..', 'at = 0s..'],
  ['time = 0s..0.56s', 'at = 0s..0.56s'],
  ['12deg', '12degs'],
  ['1.5s', '1.5sec'],
  ['3u; drag', '3uu; drag'],
  ['duration = 1.5s; fps', 'duraton = 1.5s; fsp'],
]);

// The source location identifies the token. Only fix and expected supply edits.
// Do not hand the repair loop the original source or the mutation.
function edits(source: string, { fix, expected, location }: SourceFailure): string[] {
  if (fix)
    return [
      source.slice(0, fix.span.start.offset) + fix.replacement + source.slice(fix.span.end.offset),
    ];
  const span = location?.span;
  if (!span || !expected) return [];
  // Some domains point at a whole assignment or number, others at just its name or suffix.
  const text = source.slice(span.start.offset, span.end.offset);
  const match = /^([0-9.]*)([a-zA-Z_]+)/u.exec(text);
  if (!match) return [];
  const token = match[2]!;
  const start = span.start.offset + match[1]!.length;
  const choices = new Set(expected.fields ?? expected.allowed);
  if (expected.type === 'unitless number' && match[1])
    return [source.slice(0, start) + source.slice(start + token.length)];
  const candidates: string[] = [];
  while (candidates.length < 2 && choices.size) {
    const replacement = suggestClosest(token, choices);
    if (replacement === null) break;
    choices.delete(replacement);
    candidates.push(source.slice(0, start) + replacement + source.slice(start + token.length));
  }
  return candidates;
}

function repair(entry: Entry) {
  const initial = compile(entry);
  assert.ok(!initial.ok, entry.source);
  const candidates = edits(entry.source, initial.diagnostics[0]!);
  for (let round = 1; round <= 2; round++) {
    const source = candidates.shift();
    if (source === undefined) break;
    const result = compile({ ...entry, source });
    if (result.ok) return round;
    // Prefer the next diagnosed token, then try the other candidate if no further edit is available.
    if (round === 1) candidates.unshift(...edits(source, result.diagnostics[0]!));
  }
  return 0;
}

function checkRepairs(rounds: number[]) {
  assert.ok(rounds.length >= 100);
  const repaired = rounds.filter(Boolean).length;
  assert.ok(
    repaired * 10 >= rounds.length * 9,
    `${repaired}/${rounds.length} compiled within two rounds`,
  );
}
assert.equal(new Set(corpus.map((e) => e.source)).size, corpus.length);
const rounds = corpus.map(repair);
checkRepairs(rounds);

// Force more than two independent errors in each VFX file. Reuse measured
// outcomes for the unchanged inputs, and count every failed compile.
const overBudget = corpus.map((entry, index) =>
  entry.folder === 'vfx'
    ? repair({
        ...entry,
        source: entry.source
          .replace('duration =', 'durtion =')
          .replace('loop =', 'looop =')
          .replace('palette { core =', 'palette { cor =')
          .replace('smoke =', 'smok ='),
      })
    : rounds[index]!,
);
assert.throws(() => checkRepairs(overBudget), /compiled within two rounds/u);
