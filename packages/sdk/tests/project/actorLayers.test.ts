import { registerTest } from '../../../engine-core/tests/support/pending';
import {
  createCrowdGroup,
  serializeDelta,
  validateDelta,
  type DeltaBase,
  type DeltaDocument,
} from '../../../library/sdk/three/adapters/v185';
import { colliders } from '../support/gamewire';
import { installTestPoseModule } from '../support/pose';
import timeline from '../../../library/sdk/spec/timeline.json';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createActorInstance } from '../../../library/sdk/three/core/actor';
import type { AshfoxCueEvent } from '../../../library/sdk/three/core/types';
import { EntitySimulation } from '../../../library/sdk/three/adapters/v185';
import { DeltaSession } from '../../../library/sdk/three/examples/gameplay/delta';

installTestPoseModule();
// Shared rows (mirrored in packages/library/sdk/bevy/animation/tests/animation.rs).
const ROWS = [
  'walk|1|1|stride|pivot,left_leg|footstep_l@0.4,footstep_r@0.9',
  'run|0.8|1|symmetric_stride|pivot,left_leg|footstep_l@0.32,footstep_r@0.72',
  'slash|0.7|0|action|chest,right_arm,weapon,iris|hitstop@0.42,melee_slash@0.42',
  'finish|0.6|hold|collapse|pivot,chest|collapse_end@0.5',
  'bad_upper|0.5|0|action|left_leg|',
  'unbound|0.5|0|action|root|',
  'timeline|1|1|stride|pivot|',
  'blink|1|1|action|iris|',
  'rep|0.7|0|action|chest|impact@0.42,impact@0.42',
  'full_a|1|1|action|pivot,chest|',
  'full_b|1|1|action|pivot,chest|',
] as const;
const mk = (p: THREE.Object3D, name: string, y: number) => {
  const g = new THREE.Group();
  g.name = name;
  g.userData.ashfox = { id: 'joint_' + name };

  g.position.set(0, y, 0);
  return p.add(g).children[p.children.length - 1]!;
};
const root = mk(new THREE.Scene(), 'root', 0);
root.userData.ashfox.masks = [
  ['base', 'pivot', 'left_leg'],
  ['upper', 'chest', 'right_arm', 'weapon'],
].map(([id, ...ids], priority) => ({
  id,
  priority,
  weight: 1,
  mode: 'override',
  joints: ids.map((n) => 'joint_' + n),
}));
for (const [id, mode, priority] of [
  ['kick', 'additive', 3],
  ['steady', 'override', 2],
] as const)
  root.userData.ashfox.masks.push({ id, mode, priority, weight: 0.5, joints: ['joint_pivot'] });
root.userData.ashfox.masks.push({ ...root.userData.ashfox.masks[1], id: 'gesture', priority: 4 });
const pivot = mk(root, 'pivot', 1);
mk(pivot, 'left_leg', -0.5);
const chest = mk(pivot, 'chest', 0.5);
const face = new THREE.Mesh();
chest.add(face);
mk(chest, 'iris', 0).userData = { ashfoxId: 'iris', ashfoxPatch: { mask: 3, value: 2 } };
const arm = mk(chest, 'right_arm', 0.2);
const w = mk(arm, 'weapon', 0.3);
const hand = mk(w, 'mount', 0.1);
hand.userData.ashfox = { hook: { kind: 'anchor', id: 'grasp' } };
const q = (k: string, d: number) =>
  new THREE.QuaternionKeyframeTrack(
    `${k}.quaternion`,
    [0, d],
    [0, 0, 0, 1, 0, 0.5, 0, Math.sqrt(0.75)],
  );
const clips = ROWS.map((row) => {
  const [name, dS, lp, purpose, jS, cS] = row.split('|');
  const d = Number(dS);
  const cues = cS
    ? cS.split(',').map((s, index) => {
        const [nm, t] = s.split('@');
        const anchor = nm === 'footstep_l' ? 'joint_pivot' : 'grasp';
        return {
          kind: 'event' as const,
          eventId: String(index),
          edge: 'point',
          semantic: 'event',
          name: nm!,
          phase: Number(t) / d,
          anchor,
        };
      })
    : [];
  const tr: THREE.KeyframeTrack[] = jS!
    .split(',')
    .map((k) =>
      k === 'iris'
        ? new THREE.VectorKeyframeTrack(
            'iris.scale',
            [0, 0.25],
            [0, 0, 0, 1, 1, 1],
            THREE.InterpolateDiscrete,
          )
        : q(k, d),
    );
  if (name === 'timeline')
    tr.push(new THREE.VectorKeyframeTrack('pivot.position', [0, 1], [1, 1, 0, 2, 1, 0]));
  const clip = new THREE.AnimationClip('track_' + name, name === 'timeline' ? 1.0000001 : d, tr);
  clip.userData = {
    ashfoxActions: [name],
    ashfoxDurationSeconds: d,
    ashfoxLoop: lp === '1' ? 'loop' : lp === 'hold' ? 'hold_on_last_frame' : 'once',
    ashfoxPurpose: purpose,
    ashfoxTravel: name === 'timeline' ? timeline.travel : undefined,
    ashfoxCues: name === 'timeline' ? timeline.cues : cues,
  };
  return clip;
});
const nop = async () => null;
const templates = { release() {}, instantiate: nop };
const services = { templates, spawnVfx: nop, playSound: nop, retireOwner() {} };
const ctx = { services, getManifest: nop, baseUrl: undefined, spawnChild: nop, onDispose() {} };
const template = { scene: root, animations: clips };
const model = { id: 'b', kind: 'model', files: [], colliders } as const;
const spawn = (node = root, context: object = ctx) =>
  createActorInstance('b', { root: node, template } as never, model, undefined, context as never);
const duplicate = hand.clone();
pivot.add(duplicate);
assert.throws(spawn, /ambiguous anchor "grasp"/);
duplicate.removeFromParent();
{
  const host = root.clone(),
    parent = new THREE.Group();
  parent.scale.set(3, 2, 0.5);
  parent.add(host);
  const hitzones = ['sphere', 'capsule', 'box'].map((shape, i) => ({
    id: shape,
    bone: 'joint_pivot',
    shape,
    tag: shape,
    multiplier: i ? 2 : 1,
    center: [0, 1, 1],
    localCenter: [0, 0, 1],
    ...(i === 2 ? { size: [0.2, 0.2, 0.2] } : { radius: 0.1, ...(i ? { height: 0.6 } : {}) }),
  }));
  for (const rows of [...hitzones.map((z) => [z]), hitzones]) {
    const moving = createActorInstance(
      'b',
      { root: host, template } as never,
      { ...model, colliders: { hitzones: rows } } as never,
      undefined,
      ctx as never,
    );
    moving.play('timeline', { layer: 'full' });
    moving.seekLayer('full', 0.5);
    const point = host.getObjectByName('pivot')!.localToWorld(new THREE.Vector3(0, 0, 1));
    assert.equal(moving.getHitZone({ point })?.id, rows.length === 1 ? rows[0]!.id : 'capsule');
    assert.equal(moving.getHitZone({ point: new THREE.Vector3(0, 2, 0.5) }), undefined);
    assert.equal(moving.getHitZone(rows[0]!.id)?.id, rows[0]!.id);
    moving.stop();
  }
}
registerTest(
  (async () => {
    const host = root.clone(),
      item = mk(new THREE.Scene(), 'item', 0);
    const socket = (node: THREE.Object3D, id: string, role: string) => {
      const props = { role, contract: 'Test', capacity: 'one' };
      const bone = node.parent!.userData.ashfox.id;
      const hook = { kind: 'anchor', schema: 'rig.socket', bone, id, props };
      return Object.assign(node, { userData: { ashfox: { hook } } });
    };
    const slot = 'harness.saddle_mount';
    const holder = socket(mk(host, 'fixture', 1), slot, 'grip');
    Object.assign(holder.userData.ashfox.hook.props, {
      clearanceMin: [0, 0, 0],
      clearanceMax: [1, 1, 1],
    });
    const mount = socket(mk(item, 'plug', 0), 'mount', 'grip');
    const props = Object.assign(mount.userData.ashfox.hook.props, {
      boundsMin: [0, 0, 0],
      boundsMax: [1, 1, 1],
    });
    const main = host.getObjectByName('weapon')!;
    Object.assign(main.userData.ashfox, { limb: 'arm', side: 'right', role: 'end_limb' });
    Object.assign(socket(main.children[0]!, 'grasp', 'grip').userData.ashfox.hook.props, {
      assist: 'free',
    });
    let joint = host.getObjectByName('chest')!;
    for (const role of ['upper_limb', 'lower_limb', 'end_limb']) {
      joint = mk(joint, role, role === 'upper_limb' ? 0 : 1);
      Object.assign(joint.userData.ashfox, { role, side: 'left', limb: 'arm' });
    }
    const free = socket(mk(joint, 'free', 0), 'free', 'grip');
    Object.assign(free.userData.ashfox.hook.props, {
      root: 'joint_upper_limb',
      bend: 'joint_lower_limb',
      end: 'joint_end_limb',
    });
    socket(mk(item, 'decoy', 0), 'offhand_grip', 'effect').position.x = -1;
    const carrier = spawn(host.clone(), { ...ctx, spawnChild: async () => spawn(item.clone()) });
    const attach = () => carrier.equip(slot, 'tool');
    carrier.root.scale.setScalar(1.6);
    await attach();
    const ornament = (await attach())!;
    const anchor = carrier.getAnchor(slot)!;
    anchor.parent!.rotation.z = Math.PI / 2;
    props.boundsMax[0] = 2;
    await assert.rejects(attach(), /Incompatible/);
    assert.equal(ornament.root.parent, anchor);
    assert.ok(Math.abs(ornament.root.getWorldPosition(new THREE.Vector3()).x + 1.6) < 1e-6);
    carrier.unequip(slot);
    assert.equal(carrier.getAnchor(slot), anchor);
    props.boundsMax[0] = 1;
    await attach();
    carrier.dispose();
    const target = socket(mk(item, 'target', 0), 'rail', 'support');
    item.userData.ashfox.weapon = { hands: 2 };
    const owner = spawn(host, { ...ctx, spawnChild: async () => spawn(item.clone()) });
    const equip = () => owner.equip('grasp', 'tool');
    const rail = (await equip())!.anchors.rail!;
    const extra = socket(mk(item, 'second', 0), 'extra', 'support');
    await assert.rejects(equip(), /support/);
    item.remove(extra, target);
    await assert.rejects(equip(), /support/);
    const pos = (n: THREE.Object3D) => n.getWorldPosition(new THREE.Vector3());
    for (const x of [0.3, 0.8]) {
      rail.position.x = x;
      owner.update(0.01);
      assert.ok(pos(free).distanceTo(pos(rail)) < 1e-6);
    }
    owner.unequip('grasp');
    assert.equal(pos(free).x, 0);
    owner.dispose();
  })(),
);
const { frames, period, events, toolX } = timeline.entities;
for (const sequence of [...frames, ...[30, 60, 120, 144].map((hz) => Array(hz).fill(1 / hz))]) {
  const sim = new EntitySimulation(period),
    seen: string[] = [],
    samples: (number | null)[] = [];
  let a = sim.spawn('A'),
    late = a;
  const b = sim.spawn('B'),
    tool = sim.spawn('tool');
  const runner = spawn(root.clone()),
    action = { clip: 'timeline', priority: 1 };
  runner.root.position.x = 2;
  for (const instance of [a, b, tool])
    sim.ready(instance, { actor: instance === b ? runner : spawn(root.clone()) });
  sim.onCue(({ tick, instance, eventId, edge, reason }) => {
    seen.push([tick, instance.id, eventId, edge, reason].filter(Boolean).join(':'));
    if (tick === 2 && instance === a) sim.command({ kind: 'resident', instance, value: false });
  });
  sim.onOutcome(({ resident, instance }) => {
    if (!resident && instance === a) sim.command({ kind: 'resident', instance, value: true });
  });
  const sample = () => samples.push(sim.resident(tool) ? sim.state(tool)!.current.pos[0] : null);
  for (const dt of sequence)
    sim.advance(dt, (t) => {
      if (t > 1) sample();
      if (t === 5) late = sim.spawn('A');
      if (t === 6) {
        a = sim.spawn('A');
        sim.command({ kind: 'ready', instance: late });
      }
      if (t === 7) sim.ready(a, { actor: spawn(root.clone()) });
      if ([1, 2, 7].includes(t)) sim.command({ kind: 'play', instance: t === 2 ? b : a, action });
      if (t === 1) sim.command({ kind: 'equip', instance: tool, parent: a, socket: 'grasp' });
      if (t === 1) sim.command({ kind: 'equip', instance: a, parent: tool, socket: 'grasp' });
      if (t === 4) sim.command({ kind: 'cancel', instance: b });
    });
  sample();
  assert.deepEqual(seen, events);
  assert.deepEqual(samples, toolX);
  const head = { world: 'lane', baseDigest: 'a'.repeat(64), revision: 1 };
  const base: DeltaBase = {
    ...head,
    entities: new Map(),
    cell: () => true,
    entity: () => true,
    interaction: () => true,
    window: () => false,
  };
  const entities = sim.settled(() => model.id)!;
  const cut: DeltaDocument = {
    ...head,
    period,
    tick: sim.tick,
    entities,
    cells: [
      { cell: [-1, 0, 0], blockId: 0, facing: 0, state: 0 },
      { cell: [0, 0, 0], blockId: 2, facing: 3, state: 5 },
    ],
    removed: [],
    sequences: [],
    windows: [],
    interactions: [],
  };
  const bytes = serializeDelta(cut);
  const validate = (doc: DeltaDocument) => validateDelta(serializeDelta(doc), base);
  assert.deepEqual(serializeDelta({ ...cut, entities: [...entities].reverse() }), bytes);
  const saved = validateDelta(bytes, base),
    restored = new EntitySimulation(period),
    trace: string[] = [];
  assert.deepEqual(saved.cells, cut.cells);
  assert.deepEqual(serializeDelta({ ...cut, cells: [...cut.cells].reverse() }), bytes);
  for (const { id } of saved.entities)
    restored.ready(restored.spawn(id), { actor: spawn(root.clone()) });
  restored.onCue(({ eventId, edge }) => trace.push(eventId + ':' + edge));
  assert.ok(restored.hydrate(saved.entities, saved.tick));
  restored.advance(2 * period);
  assert.deepEqual([restored.tick, ...trace], [sim.tick + 2, 'a:close', 'b:open', 'p:point']);
  restored.dispose();
  assert.throws(() => validateDelta(bytes.slice(0, -1), base));
  assert.throws(() => new DeltaSession(sim, () => undefined).snapshot(base), /busy/);
  const linked = (parent: string) => ({
    ...entities[0]!,
    link: { parent, socket: 'grasp', role: 'equipment' as const, velocity: [0, 0, 0] as const },
  });
  for (const bad of [
    { revision: 0 },
    { cells: [...cut.cells, cut.cells[0]!] },
    { cells: [{ ...cut.cells[0]!, state: 1 }] },
    { cells: [{ ...cut.cells[1]!, facing: 4 }] },
    { cells: [{ ...cut.cells[1]!, state: 16 }] },
    { baseDigest: 'b'.repeat(64) },
    { entities: [...entities, entities[0]!] },
    { entities: [linked('missing')] },
    { entities: [linked(entities[0]!.id)] },
    { period: NaN },
  ])
    assert.throws(() => validate({ ...cut, ...bad }));
  sim.command({ kind: 'play', instance: b, action: { ...action, loop: false } });
  sim.advance(9 * period);
  const x = runner.getAnchor('grasp')!.getWorldPosition(new THREE.Vector3()).x;
  assert.deepEqual([sim.state(b)?.action ?? null, x], timeline.entities.released);
  sim.command({ kind: 'cancel', instance: a });
  const play = (clip: string) =>
    sim.command({ kind: 'play', instance: b, action: { ...action, clip } });
  const joint = runner.root.getObjectByName('pivot')!.quaternion;
  for (const next of ['slash', 'cancel', 'remove'] as const) {
    play('finish');
    sim.advance(5 * period);
    const [count, end] = [seen.length, joint.y];
    assert.ok(end > 0.49);
    play('unknown');
    sim.advance(16);
    assert.deepEqual([joint.y, seen.length], [end, count]);
    if (next === 'slash') play(next);
    else sim.command({ kind: next, instance: b });
    sim.advance(period);
    assert.equal(sim.state(b) && joint.y, next === 'remove' ? undefined : 0);
  }
  sim.dispose();
}
const phases: string[] = [];
let moved = 0;
root.add(new THREE.Mesh(new THREE.BoxGeometry()));
const batch = createCrowdGroup(
  'b',
  template,
  {
    texture: 'bat',
    schemaVersion: 2,
    boneCount: 1,
    texelsPerBone: 3,
    width: 3,
    height: 2,
    fps: 1,
    format: 'rgba16f',
    clips: {
      timeline: {
        id: 0,
        clipId: 'track_timeline',
        durationSeconds: 1,
        loop: 'loop',
        frameCount: 2,
        startRow: 0,
      },
    },
  },
  new Uint16Array(24),
  2,
  new THREE.Group(),
  {
    individualCapacity: 1,
    onCue: (_, e) => phases.push(e.cue!.cycle + ':' + e.eventId + ':' + e.cue!.edge),
  },
  { services: services as never, mount: () => spawn(root.clone()) },
);
batch.play(0, 'timeline', {
  speed: 2,
  travel: { mode: 'extract', consume: (d) => (moved += d.translation[1]) },
});
batch.update(0.125);
assert.equal(phases.splice(0).join(' '), timeline.steps[0]![2]);
assert.equal(batch.drawCalls, 1);
const promoted = batch.promote(0);
assert.equal(promoted.getLayerState('full').time, 0.25);
assert.equal(batch.drawCalls, 2);
const box = promoted.root.children.find((o): o is THREE.Mesh => o instanceof THREE.Mesh)!;
const materials = [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial()];
box.material = materials;
box.geometry = box.geometry.clone();
for (const [start, count, visible, calls] of [
  [0, 12, true, 3],
  [0, 12, false, 2],
  [6, 6, false, 1],
  [0, 0, true, 1],
] as const) {
  box.geometry.setDrawRange(start, count);
  materials[1]!.visible = visible;
  assert.equal(batch.drawCalls, calls);
}
box.geometry.setDrawRange(0, 6);
promoted.root.visible = false;
assert.equal(batch.drawCalls, 1);
batch.setCount(0);
assert.equal(batch.drawCalls, 0);
batch.setCount(2);
assert.equal(batch.drawCalls, 2);
for (const ancestor of [batch.root, batch.root.parent!]) {
  ancestor.visible = false;
  assert.equal(batch.drawCalls, 0);
  ancestor.visible = true;
}
batch.remove(1);
assert.throws(() => batch.play(1, 'timeline', { requires: ['contacts'] }), /capacity/);
const hidden = new THREE.Matrix4();
batch.meshes[0]!.getMatrixAt(1, hidden);
assert.equal(hidden.determinant(), 0);
assert.throws(() => batch.play(0, 'timeline', { mask: ['missing'] }), /Unknown skeleton/);
assert.equal(batch.playback(0)?.time, 0.25);
batch.update(0.125);
assert.ok(batch.demote(0));
assert.equal(batch.drawCalls, 1);
batch.setCount(0);
batch.update(1);
batch.setCount(1);
assert.equal(phases.splice(0).join(' '), timeline.steps[2]![2]);
assert.equal(moved, 2.5);
batch.remove(0);
batch.play(0, 'timeline', { requires: ['grip'] });
assert.equal(batch.playback(0)?.individual, true);
assert.deepEqual(phases, ['2:b:close', '0:start:point']);
batch.remove(0);
assert.equal(batch.drawCalls, 1);
batch.dispose();
assert.equal(batch.drawCalls, 0);

const actor = spawn();
for (const [name, mask, word] of [
  ['slash', ['joint_right_arm'], 0],
  ['slash', ['joint_chest'], 2],
  ['blink', undefined, 2],
] as const) {
  actor.play(name, { layer: 'gesture', mask });
  actor.update(0.24);
  assert.equal(face.userData.ashfoxChoice, 0);
  actor.update(0.02);
  assert.equal(face.userData.ashfoxChoice, word);
  actor.stopLayer('gesture', 0);
  assert.equal(face.userData.ashfoxChoice, 0);
}
assert.throws(() => actor.play('blink', { layer: 'base' }), /No eligible tracks/);
const trace: string[] = [];
actor.onCue('*', (e: AshfoxCueEvent) => {
  if (e.cue?.clip === 'track_timeline') {
    assert.ok(e.instance === root.uuid && e.generation > 0);
    const key = `${e.cue.cycle}:${e.eventId}:${e.cue.edge}`;
    trace.push(e.reason ? `${key}:${e.reason}` : key);
    return;
  }
  const target = e.name === 'footstep_l' ? pivot : hand;
  assert.deepEqual(e.worldPosition, target.getWorldPosition(new THREE.Vector3()).toArray());
  trace.push(`${e.layer}:${e.cue!.cycle}:${e.name}@${e.time}`);
});
const tick = (dt: number) => (actor.update(dt), trace.splice(0));
for (const layer of ['kick', 'steady', 'base']) actor.play('timeline', { layer });
for (let i = 0; i < 2; i++) {
  for (const layer of ['kick', 'steady', 'base'])
    actor.seekLayer(layer, layer === 'base' ? 0.5 : 0);
  assert.ok(Math.abs(pivot.position.x - 1.75) < 1e-6);
}
actor.play('walk', { layer: 'steady', transitionDuration: 0 });
actor.seekLayer('steady', 0);
assert.ok(Math.abs(pivot.position.x - 2) < 1e-6);
actor.stop();
trace.length = 0;
const st = () => actor.getLayerState('base');
actor.play('walk', { layer: 'base', mask: ['joint_pivot', 'joint_left_leg'] });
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
const deltas: number[][] = [];
actor.play('timeline', {
  layer: 'base',
  phaseMatch: false,
  travel: { mode: 'extract', consume: (d) => deltas.push([...d.translation, d.radians]) },
});
for (const [op, value, expected] of timeline.steps) {
  if (op === 'seek') actor.seekLayer('base', Number(value));
  else if (op === 'stop') actor.stop();
  else actor.update(Number(value));
  assert.equal(trace.splice(0).join(' '), expected);
}
assert.equal(deltas.length, timeline.deltas.length);
deltas.forEach((d, i) =>
  assert.ok(d.every((v, j) => Math.abs(v - timeline.deltas[i]![j + 3]!) < 1e-12)),
);
const replace = actor.onCue('blade', (e) => {
  if (e.cue?.edge === 'open') actor.play('walk', { layer: 'base', phaseMatch: false });
});
actor.play('timeline', {
  layer: 'base',
  travel: { mode: 'extract', consume: (d) => deltas.push([...d.translation]) },
});
assert.deepEqual(tick(2.5), ['0:start:point', '0:a:close:interrupt']);
assert.equal(deltas.length, timeline.deltas.length + 1);
assert.equal(st().time, 0);
replace();
actor.stop();
let distance = 0;
actor.play('timeline', { layer: 'base', travel: { mode: 'host', distanceMeters: () => distance } });
tick(1);
assert.equal(st().time, 0);
distance = Math.SQRT1_2;
tick(1);
assert.ok(Math.abs(st().time - 0.5) < 1e-12);
actor.stop();
trace.length = 0;
const hit = ['upper:0:hitstop@0.42', 'upper:0:melee_slash@0.42'];
const sp = 0.4199999995;
for (const [n, l, lp, sc, dts, exp] of [
  ['slash', 'upper', false, 1, [0.43], hit],
  ['slash', 'upper', false, 1, [sp, 0.43 - sp], hit],
  ['slash', 'upper', true, 1, [sp, 0.43 - sp], hit],
  ['slash', 'upper', true, 2, [sp / 2, (0.43 - sp) / 2], hit],
  ['rep', 'upper', false, 1, [sp, 0.43 - sp], ['upper:0:impact@0.42', 'upper:0:impact@0.42']],
] as const) {
  actor.stop();
  actor.play(n, { layer: l, loop: lp, timeScale: sc, phaseMatch: false });
  assert.deepEqual(dts.flatMap(tick), [...exp]);
}
actor.stop();
actor.play('walk', { layer: 'base' });
actor.play('slash', { layer: 'upper' });
assert.deepEqual(tick(1), ['base:0:footstep_l@0.4', ...hit, 'base:0:footstep_r@0.9']);
actor.stop();
for (const weight of [0, 1])
  for (const advance of [false, true]) {
    actor.play('full_a', { weight: 1 - weight, timeScale: 2, owner: { priority: 10, allow: [] } });
    actor.setLayerWeight('full', weight, 0);
    if (advance) tick(0.01);
    actor.play('full_b');
    const live = actor.getLayerState('full');
    assert.deepEqual([live.clip, live.timeScale], weight ? ['full_a', 2] : ['full_b', 1]);
    actor.stop();
  }
for (const [name, point, first, second] of [
  ['walk', 'footstep_l', hit.join(','), 'base:0:footstep_l@0.4,base:0:footstep_r@0.9'],
  [
    'timeline',
    'bolt',
    `0:start:point,0:a:open,${hit.join(',')},0:a:close,0:b:open,0:b:close:seek`,
    '0:a:open,0:a:close,0:b:open,0:p:point,0:b:close,0:end:point,1:start:point',
  ],
] as const) {
  let calls = 0;
  const off = actor.onCue(point, () => {
    calls++;
    actor.seekLayer('base', 0.1);
  });
  actor.play(name, { layer: 'base' });
  actor.play('slash', { layer: 'upper' });
  assert.equal(tick(1.01).join(','), first);
  assert.equal(calls, 1);
  off();
  assert.equal(tick(0.91).join(','), second);
  actor.stop();
}
actor.play('full_a', { owner: { priority: 1, allow: ['reaction:stagger'] } });
assert.equal(actor.play('full_b'), null);
const rotation = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 1);
const reaction = [{ joint: 'joint_chest', sample: { rotation } }];
actor.setReaction('stagger', reaction, 0.5);
actor.setReaction('recoil', reaction);
for (let i = 0; i < 2; i++) {
  actor.seekLayer('full', 0);
  assert.ok(Math.abs(chest.quaternion.x - Math.sin(0.25)) < 1e-6);
}
actor.stop();
const keep = JSON.stringify(st());
for (const dt of [0, -0.1, NaN, Infinity, -Infinity, 1e20])
  assert.ok(!tick(dt).length && JSON.stringify(st()) === keep);
const wS = () => st().effectiveWeight + actor.getLayerState('upper').effectiveWeight;
actor.play('walk', { layer: 'base' });
actor.play('slash', { layer: 'upper', loop: true });
actor.play('full_a', { layer: 'full', weight: 0.4 });
assert.ok(Math.abs(wS() - 1.2) < 1e-9);
actor.play('full_a', { layer: 'full', weight: 1 });
const bt0 = st().time;
for (const n of ['full_b', 'full_a', ''] as const) {
  if (n) actor.play(n, { layer: 'full', weight: 1, transitionDuration: 0.4 });
  assert.ok(wS() === 0 && (tick(0.2), wS() === 0));
}
assert.ok(!actor.getLayerState('full').outgoingClip && st().time > bt0);
actor.stopLayer('full');
assert.ok(wS() === 2 && Number.isFinite(pivot.quaternion.y));
actor.stop();
const eq = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const far = new THREE.Vector3(0, 0, 1000);
for (const next of ['walk', 'run', 'slash']) {
  const samples = [undefined, far].map((eye) => {
    actor.stop();
    const walk = actor.play('walk', { layer: 'base' })!;
    actor.update(0.25, eye);
    assert.equal(walk.time, eye ? 0 : 0.25);
    const base = next === 'run' ? actor.play('run', { layer: 'base' })! : walk;
    const upper = next === 'slash' ? actor.play('slash', { layer: 'upper' }) : null;
    assert.deepEqual(tick(0.05), []);
    assert.equal(st().time, next === 'run' ? 0.25 : 0.3);
    assert.equal(base.time, st().time);
    if (next === 'slash') {
      assert.equal(upper?.time, 0.05);
      assert.equal(actor.getLayerState('upper').time, upper.time);
    }
    const pose = [pivot.quaternion.clone(), chest.quaternion.clone()];
    if (next === 'run') {
      const off = actor.onCue('footstep_l', () => pose.push(pivot.quaternion.clone()));
      actor.update(0.07, eye);
      off();
      assert.deepEqual(trace.splice(0), ['base:0:footstep_l@0.32']);
      assert.equal(base.time, 0.32);
    }
    return pose;
  });
  assert.deepEqual(samples[1], samples[0]);
}
actor.stop();
const aW = actor.play('walk', { layer: 'base', phaseMatch: false })!;
tick(0.5);
const fA = (n: string, w: number, td = 0) =>
  actor.play(n, { layer: 'full', weight: w, transitionDuration: td, phaseMatch: false })!;
let cur = fA('full_a', 1);
tick(0.01);
const cases = [
  'full_b|0.2|1,0.6,0.2',
  'full_a|1|0.2,0.6,1',
  'full_a|1|1,1,1',
  'full_b|0.2|1,0.6',
  'full_a|0.8|0.6,0.7,0.8',
];
for (const row of cases) {
  const [n, wS, tS] = row.split('|');
  const prev = cur;
  const pts = tS!.split(',').map(Number);
  cur = fA(n!, Number(wS), 0.4);
  for (let i = 0; i < pts.length; i += 1) {
    if (i > 0) tick(0.2);
    const [tot, bw] = [pts[i]!, 1 - pts[i]!];
    const [ft, fw] = [
      prev.getEffectiveWeight() + cur.getEffectiveWeight(),
      cur.getEffectiveWeight(),
    ];
    assert.ok(eq(ft, tot) && eq(aW.getEffectiveWeight(), bw) && eq(st().effectiveWeight, bw));
    assert.ok(eq(actor.getLayerState('full').effectiveWeight, fw));
    assert.ok(
      pts.length === 3 && i === 2
        ? !prev.isRunning() && !actor.getLayerState('full').outgoingClip
        : cur.isRunning(),
    );
    if (row === cases[0] && i === 1) assert.ok(Math.abs(pivot.quaternion.y - 0.2145) < 0.02);
  }
}
const sl = (w: number, d = 0) => actor.setLayerWeight('full', w, d);
const chk = (a: THREE.AnimationAction, b: THREE.AnimationAction, eO: number, eI: number) => {
  const bw = 1 - (eO + eI);
  assert.ok(eq(a.getEffectiveWeight(), eO) && eq(b.getEffectiveWeight(), eI));
  assert.ok(eq(aW.getEffectiveWeight(), bw) && eq(st().effectiveWeight, bw));
  assert.ok(eq(actor.getLayerState('full').effectiveWeight, eI));
};
const fs = () => actor.getLayerState('full');
const o1 = (tick(0.01), fA('full_a', 1));
const i1 = (tick(0.01), fA('full_b', 1, 0.4));
actor.stopLayer('full', 0.1);
for (const [dt, eO, eI] of [
  [0, 1, 0],
  [0.05, 0.4375, 0.0625],
  [0.049, 0.007525, 0.002475],
  [0.002, 0, 0],
] as const) {
  if (dt) tick(dt);
  chk(o1, i1, eO, eI);
}
assert.ok(!o1.isRunning() && !i1.isRunning() && !fs().clip && pivot.quaternion.y > 0.2);
const [o2, i2] = [fA('full_a', 1), (tick(0.01), fA('full_b', 1, 1))];
assert.ok((sl(0, 0), chk(o2, i2, 0, 0), fs().outgoingClip === 'full_a' && !fs().time));
assert.ok((sl(1, 0), chk(o2, i2, 1, 0), sl(0, 0.1), tick(0.05), chk(o2, i2, 0.475, 0.025), 1));
assert.ok((tick(0.05), chk(o2, i2, 0, 0), fs().outgoingClip === 'full_a' && eq(fs().time, 0.1)));
assert.ok((sl(1, 0), chk(o2, i2, 0.9, 0.1), actor.stopLayer('full', 0), chk(o2, i2, 0, 0), 1));
assert.ok(!o2.isRunning() && !i2.isRunning() && !fs().clip);
const [o3, i3] = [fA('full_a', 1), (tick(0.01), fA('full_b', 0.2, 0.4))];
assert.ok((tick(0.2), actor.stopLayer('full', 0.1), tick(0.05), chk(o3, i3, 0.1875, 0.0625), 1));
const i4 = fA('full_a', 0.8, 0.4);
assert.ok((chk(i3, i4, 0.25, 0), tick(0.4), chk(i3, i4, 0, 0.8), !i3.isRunning()));
actor.stop();
actor.play('walk', { layer: 'base', phaseMatch: false });
const [o5, i5] = [(tick(0.31), fA('full_a', 1)), (tick(0.01), fA('full_b', 0, 0.4))];
assert.ok((assert.deepEqual(tick(0.1), ['base:0:footstep_l@0.4']), chk(o5, i5, 0.75, 0), 1));
const badKeep = JSON.stringify(st());
const bad = [
  ['nope', 'base', 0, 1],
  ['bad_upper', 'upper', 0, 1],
  ['unbound', 'base', 0, 1],
  ['walk', 'base', -0.1, 1],
  ['walk', 'base', NaN, 1],
  ['walk', 'base', 0, 1.5],
] as const;
for (const [n, layer, td, weight] of bad)
  assert.throws(() => actor.play(n, { layer, transitionDuration: td, weight }));
assert.ok(JSON.stringify(st()) === badKeep && hand.getWorldPosition(new THREE.Vector3()).y > 0);
actor.die();
assert.deepEqual(tick(0.6), ['full:0:collapse_end@0.5']);
assert.equal(actor.lifecycleState, 'dead');
actor.dispose();
console.log('actorLayers: ok');
