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
  ['1u + 2s', 'asset.value.unit-mismatch'],
  ['1 / 0', 'asset.value.division-by-zero'],
  ['[1u, 2u, 3u]', 'asset.invalid-property'],
  ['50% + 0.25 + missing * 2', 'asset.value.unknown-name'],
  ['missing + 2', 'asset.value.unknown-name'],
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
  literal = 0.5; fraction = 1 / 2; product = 2 * 3; zero = 0;
  amount = 2 * 3 + 1; distance = 1u + 2u;
  nested = 1 / 2 + 1 / 2; negative = -(1 / 2); half = 6u / 2;
  scaled = 0.5 + 1; weight = 50% + 0.25; mixed = (50% + 0.25) + (1 / 8);
  enabled = false; matches = 2 > 1; tag = impact; label = "heavy";
  tint = #123456; sound_label = "field";
`);
assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
const clip = Object.values(result.model.animations)[0]!;
assert.equal(clip.cues?.length, 1);
assert.deepEqual(clip.cues[0]!.payload, {
  literal: 0.5,
  fraction: 0.5,
  product: 6,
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
