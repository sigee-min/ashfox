import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createActorInstance } from '../../../../packages/library/sdk/three/core/actor';
import type { AshfoxCueEvent } from '../../../../packages/library/sdk/three/core/types';

// Shared rows (mirrored in packages/library/sdk/bevy/animation/tests/animation.rs).
const ROWS = [
  'walk|1|1|stride|pelvis,left_leg|footstep_l@0.4,footstep_r@0.9',
  'run|0.8|1|stride|pelvis,left_leg|footstep_l@0.32,footstep_r@0.72',
  'slash|0.7|0|action|chest,right_arm,weapon|hitstop@0.42,melee_slash@0.42',
  'death|0.6|0|action|pelvis,chest|collapse_end@0.5',
  'bad_upper|0.5|0|action|left_leg|',
  'dup_seam|1|1|stride|pelvis|footstep_l@0,footstep_l@1',
] as const;
const mk = (p: THREE.Object3D, name: string, y: number) => {
  const g = new THREE.Group();
  g.name = name;
  g.position.set(0, y, 0);
  return p.add(g).children[p.children.length - 1]!;
};
const root = mk(new THREE.Scene(), 'root', 0);
const pelvis = mk(root, 'pelvis', 1);
mk(pelvis, 'left_leg', -0.5);
const w = mk(mk(mk(pelvis, 'chest', 0.5), 'right_arm', 0.2), 'weapon', 0.3);
const hand = mk(w, 'anchor_main_hand', 0.1);
const q = (k: string, d: number) =>
  new THREE.QuaternionKeyframeTrack(`${k}.quaternion`, [0, d], [0, 0, 0, 1, 0, 0.5, 0, 0.8]);
const clips = ROWS.map((row) => {
  const [name, dS, lp, purpose, jS, cS] = row.split('|');
  const d = Number(dS);
  const cues = cS
    ? cS.split(',').map((s) => {
        const [nm, t] = s.split('@');
        return { kind: 'event' as const, name: nm!, time: Number(t) };
      })
    : [];
  const tr = jS!.split(',').map((k) => q(k, d));
  const clip = new THREE.AnimationClip(name!, d, tr);
  clip.userData = {
    ashfoxLoop: lp === '1' ? 'loop' : 'once',
    ashfoxPurpose: purpose,
    ashfoxCues: cues,
  };
  return clip;
});
const nop = async () => null;
const templates = { release() {}, instantiate: nop };
const services = { templates, spawnVfx: nop, playSound: nop, retireOwner() {} };
const ctx = { services, getManifest: nop, baseUrl: undefined, spawnChild: nop, onDispose() {} };
const tpl = { root, template: { scene: root, animations: clips } };
const actor = createActorInstance(
  'b',
  tpl as never,
  { id: 'b', kind: 'model', files: [] },
  undefined,
  ctx as never,
);
const trace: string[] = [];
actor.onCue('*', (e: AshfoxCueEvent) => trace.push(`${e.layer}:${e.cycle}:${e.name}@${e.time}`));
const tick = (dt: number) => (actor.update(dt), trace.splice(0));
const st = () => actor.getLayerState('base');
actor.play('walk', { layer: 'base' });
assert.deepEqual(tick(0.5), ['base:0:footstep_l@0.4']);
actor.play('slash', { layer: 'upper' });
assert.deepEqual(tick(0.45), [
  'base:0:footstep_r@0.9',
  'upper:0:hitstop@0.42',
  'upper:0:melee_slash@0.42',
]);
assert.ok(!tick(0.1).length && st().cycle === 1 && Math.abs(st().time - 0.05) < 1e-5);
actor.play('run', { layer: 'base', transitionDuration: 0.2 });
assert.ok(Math.abs(st().time - 0.04) < 1e-5 && !tick(0.1).length && st().outgoingClip === 'walk');
assert.ok(!tick(0.1).length && st().outgoingClip === null);
const l7 = [0, 1, 2, 3].flatMap((c) => [
  `base:${c}:footstep_l@0.32`,
  ...(c < 3 ? [`base:${c}:footstep_r@0.72`] : []),
]);
assert.deepEqual(tick(2.5), l7);
actor.play('dup_seam', { layer: 'base', phaseMatch: false });
assert.deepEqual(tick(1), ['base:0:footstep_l@0', 'base:0:footstep_l@1']);
assert.deepEqual(tick(0.5), []);
const keep = JSON.stringify(st());
const bad = [
  ['nope', 'base', 0, 1],
  ['bad_upper', 'upper', 0, 1],
  ['walk', 'base', -0.1, 1],
  ['walk', 'base', NaN, 1],
  ['walk', 'base', 0, 1.5],
] as const;
for (const [n, layer, td, weight] of bad)
  assert.throws(() => actor.play(n, { layer, transitionDuration: td, weight }));
assert.ok(JSON.stringify(st()) === keep && hand.getWorldPosition(new THREE.Vector3()).y > 0);
actor.die('death');
assert.deepEqual(tick(0.6), ['full:0:collapse_end@0.5']);
assert.equal(actor.lifecycleState, 'dead');
actor.dispose();
console.log('actorLayers: ok');
