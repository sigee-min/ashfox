import * as expressions from '../../../src/compiler/program/asset/value/compile';
import { observe } from '../../audit/namecapture';
import assert from 'node:assert/strict';
import { compileAssetWorkspaceEntry } from '../../../src';
import { creatureSource } from '../../animation/authorfixture';
import { workspaceFixture } from '../../project/workspace/fixtures';

const compileCue = (payload: string) => {
  const source = creatureSource(
    `motion m for Rig {
    duration = 1s; fps = 20; loop = once;
    track torso.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 1s = (10deg, 0deg, 0deg) linear;
    }
    cue 0.5s event "hit" { ${payload} };
  }`,
    ['m'],
  );
  const workspace = workspaceFixture([{ path: 'creature/main.ashfox', source }], {
    root: 'creature',
    packageName: 'creature',
    entries: [{ name: 'creature', path: 'main.ashfox' }],
  });
  const result = compileAssetWorkspaceEntry(workspace, {
    packageName: 'creature',
    entryName: 'creature',
  });
  return { source, result };
};

for (const [expression, code] of [
  ['9007199254740992 + 1', 'asset.value.unsafe-number'],
  ['-9007199254740992', 'asset.value.unsafe-number'],
  ['2u * 0.5s', 'asset.value.invalid-operator'],
  ['1u + 2s', 'asset.value.unit-mismatch'],
  ['1 / 0', 'asset.value.division-by-zero'],
  ['[1u, 2u, 3u]', 'asset.invalid-property'],
  ['50% + 0.25 + missing * 2', 'asset.value.unknown-name'],
  ['missing + 2', 'asset.value.unknown-name'],
  ['texels(2u, 1.5)', 'asset.value.unit-mismatch'],
  ['texels(2, 4)', 'asset.value.invalid-call'],
  ['true + 1', 'asset.value.invalid-operator'],
] as const) {
  const { source, result } = compileCue(`valid = 42; broken = ${expression};`);
  assert.ok(!result.ok, expression);
  const issue = result.diagnostics.find((item) => item.code === code);
  assert.ok(issue?.source, JSON.stringify(result.diagnostics));
  assert.equal(issue.source.path, 'creature/main.ashfox');
  assert.equal(source.slice(issue.source.start.offset, issue.source.end.offset), expression);
}

const { result } = compileCue(`
  pixels = texels(2u, 4); computed = texels(2u, 2 * 2);
  literal = 0.5; fraction = 1 / 2; product = 2 * 3; zero = 0;
  modulo = (4u / 2u) % 2; added = (5 % 2) + 1; quotient = (4u / 2u) + 1;
  remainder = (2 * 3) % 4; amount = 2 * 3 + 1; distance = 1u + 2u;
  nested = 1 / 2 + 1 / 2; negative = -(1 / 2); half = 6u / 2;
  scaled = 0.5 + 1; weight = 50% + 0.25; mixed = (50% + 0.25) + (1 / 8);
  enabled = false; matches = 2 > 1; tag = impact; label = "heavy";
  tint = #123456; sound_label = "field";
`);
assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
const clip = Object.values(result.model.animations)[0]!;
assert.equal(clip.cues?.length, 1);
assert.deepEqual(clip.cues[0]!.payload, {
  pixels: 8,
  computed: 8,
  literal: 0.5,
  fraction: 0.5,
  product: 6,
  modulo: 0,
  added: 2,
  quotient: 3,
  remainder: 2,
  amount: 7,
  distance: 3,
  nested: 1,
  negative: -0.5,
  half: 3,
  scaled: 1.5,
  weight: 0.75,
  mixed: 0.875,
  zero: 0,
  enabled: false,
  matches: true,
  tag: 'impact',
  label: 'heavy',
  tint: '#123456',
  sound_label: 'field',
});

const multiple = compileCue('bad = 2 / 0; valid = true; other = [1u, 2u];').result;
assert.ok(!multiple.ok);
assert.deepEqual(
  multiple.diagnostics.map(({ code }) => code),
  ['asset.value.division-by-zero', 'asset.invalid-property'],
);

const empty = compileCue('').result;
assert.ok(empty.ok);
const emptyCue = Object.values(empty.model.animations)[0]!.cues?.[0];
assert.ok(emptyCue);
assert.ok(!Object.hasOwn(emptyCue, 'payload'));

for (const first of ['1', '2', '1 / 0']) {
  const { source, result: parsed } = compileCue(`damage = ${first}; damage = 2; other = 1u + 1s;`);
  assert.ok(!parsed.ok);
  const duplicate = parsed.diagnostics.find(
    (d) => d.code === 'workspace.source.duplicate-property',
  );
  assert.equal(duplicate?.source?.start.offset, source.lastIndexOf('damage'));
  const { result } = compileCue(`damage = ${first}; other = 1u + 1s;`);
  assert.ok(!result.ok);
  assert.ok(result.diagnostics.some((d) => d.code === 'asset.value.unit-mismatch'));
  assert.equal(
    result.diagnostics.some((d) => d.code === 'asset.value.division-by-zero'),
    first === '1 / 0',
  );
}

const fields =
  'gain.left = 2 * 0.5; gain.right = 0.5 * 2; nested = (0.5 * 50%) / (1 / 2); id = 9007199254740991; distance = 2u * 0.5;';
const offsets: number[] = [];
const products = observe(
  expressions,
  'compileAssetExpression',
  (original) =>
    (...args) => {
      offsets.push(args[0].span.start.offset);
      return original(...args);
    },
  () => compileCue(fields),
);
assert.ok(
  products.result.ok,
  products.result.ok ? '' : JSON.stringify(products.result.diagnostics),
);
const start = products.source.indexOf(fields);
assert.equal(
  offsets.filter((offset) => offset >= start && offset < start + fields.length).length,
  5,
);
assert.deepEqual(Object.values(products.result.model.animations)[0]!.cues?.[0]?.payload, {
  'gain.left': 1,
  'gain.right': 1,
  nested: 0.5,
  id: Number.MAX_SAFE_INTEGER,
  distance: 1,
});
