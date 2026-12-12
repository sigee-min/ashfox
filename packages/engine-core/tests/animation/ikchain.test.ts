import assert from 'node:assert/strict';
import { openAssetProject } from '../../src';
import { workspaceFixture } from '../project/workspace/fixtures';
import { creatureSource, onlyClip, channelOf } from './authorfixture';

const compile = (source: string) =>
  openAssetProject({
    workspace: workspaceFixture([{ path: 'creature/main.ashfox', source }], {
      root: 'creature',
      packageName: 'creature',
      entries: [{ name: 'creature', path: 'main.ashfox' }],
    }),
    entry: { packageName: 'creature', entryName: 'creature' },
    identity: {
      id: 'project:ikchain',
      revision: 'r1',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  });
const sourceFor = (body: string) =>
  creatureSource(`motion m for Rig { duration = 1s; fps = 20; loop = once; ${body} }`, ['m']);
const chain = 'chain = [left_thigh, left_shin];';
const track = `track left_thigh.rotation {
key 0s = (0deg, 0deg, 0deg) linear;
key 0.5s = (60deg, 0deg, 0deg) linear;
key 1s = (0deg, 0deg, 0deg) linear;
}`;

// Reject malformed limbs even when the motion does not opt into IK.
for (const replacement of [
  'chain = [left_thigh, right_thigh];',
  'chain = [left_shin, left_thigh];',
  'chain = [left_thigh, left_thigh];',
  'chain = [pelvis, left_shin];',
  'chain = [left_shin, left_foot];',
  'chain = [root, pelvis];',
  'chain = [absent, left_shin];',
  ...['right_foot', 'left_thigh', 'left_shin', 'absent'].map(
    (id) => `${chain} end_effector = ${id};`,
  ),
]) {
  const source = sourceFor(track).replace(chain, replacement);
  const result = compile(source);
  assert.ok(!result.ok, replacement);
  const issue = result.diagnostics.find((d) => d.code === 'asset.missing-ik-joint');
  assert.ok(issue, JSON.stringify(result.diagnostics));
  assert.equal(issue.source?.path, 'creature/main.ashfox');
  assert.equal(issue.source?.start.offset, source.indexOf('ik_limb leg_l'));
}

const baked = (source: string) => {
  const result = compile(source);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  return onlyClip(result.project.document);
};
const gait = `layer walk : biped_walk {
  thigh_l = left_thigh; shin_l = left_shin; thigh_r = right_thigh; shin_r = right_shin;
  foot_l = leg_l; foot_r = leg_r; arm_l = arm_l; arm_r = arm_r;
}`;
for (const body of [`${track} ik leg_l { foot_lock = 0s..1s; }`, gait]) {
  const source = sourceFor(body);
  const inferred = baked(source);
  const explicit = baked(source.replace(chain, `${chain} end_effector = left_foot;`));
  assert.deepEqual(explicit, inferred);
  const rotation = channelOf(inferred, 'left_shin', 'rotation');
  assert.ok(rotation && rotation.keys.length > 1);
}

// A branching lower joint needs an explicit choice.
baked(sourceFor(track).replace(chain, 'chain = [root, pelvis]; end_effector = left_thigh;'));
