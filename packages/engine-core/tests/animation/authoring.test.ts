import assert from 'node:assert/strict';
import {
  compileProjectBundleResolved,
  readExportAdapterInput,
  validateProjectDocument,
} from '../../src';
import { analyzeProjectAnimationCapabilities } from '../../src/animation/capability/project';
import { quatAngleDeg, quatFromEulerXyzDeg } from '../../src/animation/quat';
import type { Quat } from '../../src/animation/contract';
import type { Vec3 } from '../../src/model/identity';
import { channelOf, compileCreature, diagnosticCodes, onlyClip } from './authorfixture';

const hold = (joint: string, deg: number): string =>
  `track ${joint}.rotation { key 0s = (${deg}deg, 0deg, 0deg) linear; key 1s = (${deg}deg, 0deg, 0deg) linear; }`;

const rotationAt = (motion: string, joint: string, t: number): Quat => {
  const compiled = compileCreature(motion, ['m']);
  assert.ok(compiled.ok, JSON.stringify(diagnosticCodes(compiled)));
  if (!compiled.ok) return [0, 0, 0, 1];
  const ch = channelOf(onlyClip(compiled.document), joint, 'rotation');
  assert.ok(ch, `${joint} rotation baked`);
  const key = ch.keys.reduce((best, k) =>
    Math.abs(k.timeSeconds - t) < Math.abs(best.timeSeconds - t) ? k : best,
  );
  return (
    (key.quaternion as Quat | undefined) ??
    quatFromEulerXyzDeg(key.value.map(Number) as unknown as Vec3)
  );
};

const pitchOf = (q: Quat): number => quatAngleDeg([0, 0, 0, 1], q);
const motionOf = (body: string): string =>
  `  motion m for Rig { duration = 1s; fps = 20; loop = once;\n    ${body}\n  }`;
const codesOf = (body: string): readonly string[] =>
  diagnosticCodes(compileCreature(motionOf(body), ['m']));

// R4-29: an unmasked override layer keeps joints it does not animate.
const kept = rotationAt(
  motionOf(`${hold('torso', 30)}\n    layer look { mode = override; ${hold('head', 10)} }`),
  'torso',
  0.5,
);
assert.ok(Math.abs(pitchOf(kept) - 30) < 0.5, `override keeps base torso (${pitchOf(kept)})`);
// R4-29: `weight` blends an override layer.
const half = rotationAt(
  motionOf(`layer half : override { weight = 0.5; ${hold('torso', 60)} }`),
  'torso',
  0.5,
);
assert.ok(Math.abs(pitchOf(half) - 30) < 0.5, `weight 0.5 halves override (${pitchOf(half)})`);
// R4-29: the `mode = ...;` property form is honoured.
const added = rotationAt(
  motionOf(`${hold('torso', 30)}\n    layer lift { mode = additive; ${hold('torso', 20)} }`),
  'torso',
  0.5,
);
assert.ok(Math.abs(pitchOf(added) - 50) < 0.5, `mode = additive adds (${pitchOf(added)})`);
// R4-29: layer properties are closed and checked.
for (const [body, code] of [
  [`layer x { blend = 2; ${hold('head', 5)} }`, 'asset.invalid-property'],
  [`layer x { mask = [hed]; ${hold('head', 5)} }`, 'asset.motion-target'],
  [`layer x { weight = 1.5; ${hold('head', 5)} }`, 'asset.invalid-property'],
  [`layer x { mirror = flip; ${hold('head', 5)} }`, 'asset.invalid-property'],
  [`layer x : additive { mode = override; ${hold('head', 5)} }`, 'asset.invalid-property'],
] as const) {
  assert.ok(codesOf(body).includes(code), `${body} -> ${code}: ${codesOf(body)}`);
}

// R4-30: gait roles follow the authored joint / ik_limb mapping.
const LEGS =
  'thigh_l = left_thigh; shin_l = left_shin; thigh_r = right_thigh; shin_r = right_shin; foot_l = leg_l; foot_r = leg_r;';
const GAIT_MAP = `${LEGS} arm_l = arm_l; arm_r = arm_r;`;
const walk = compileCreature(motionOf(`layer walk : biped_walk { ${GAIT_MAP} }`), ['m']);
assert.ok(walk.ok, JSON.stringify(diagnosticCodes(walk)));
if (walk.ok) {
  const clip = onlyClip(walk.document);
  for (const joint of ['left_thigh', 'right_thigh', 'arm_l', 'torso']) {
    const ch = channelOf(clip, joint, 'rotation');
    assert.ok(ch && ch.keys.length > 2, `gait animates mapped joint ${joint}`);
  }
  assert.ok(
    (clip.cues ?? []).some((c) => c.anchor === 'foot_r'),
    'footstep cue on foot_r',
  );
}
for (const [body, code] of [
  ['layer walk : biped_walk { foot_l = leg_l; foot_r = leg_r; }', 'asset.motion-target'],
  [`layer walk : biped_walk { ${GAIT_MAP} frequency = 2; }`, 'asset.invalid-property'],
  [
    `layer walk : biped_walk { ${GAIT_MAP.replace('foot_l = leg_l', 'foot_l = leg_q')} }`,
    'asset.invalid-property',
  ],
  [`layer walk : biped_walk { ${LEGS} arm_l = head_x; arm_r = arm_r; }`, 'asset.motion-target'],
] as const) {
  assert.ok(codesOf(body).includes(code), `${body} -> ${code}: ${codesOf(body)}`);
}
assert.deepEqual(
  codesOf(`layer walk : biped_walk { ${LEGS} arm_l = none; arm_r = none; }`),
  [],
  'roles can be disabled explicitly',
);

// R4-32: combat ops on joints without the written channel are diagnosed, not dropped.
for (const body of [
  'squash head { at = 0.2s; duration = 0.1s; axis = y; amount = -0.2; }',
  'smear arm_l { range = 0.2s..0.3s; stretch = 1.4; }',
  'hitstop { at = 0.3s; hold = 0.05s; shake = 0.2u; joint = torso; }',
]) {
  assert.ok(codesOf(body).includes('asset.motion-channel'), `${body}: ${codesOf(body)}`);
}
assert.deepEqual(codesOf('hitstop { at = 0.3s; hold = 0.05s; shake = 0.2u; }'), []);

// R4-33: cue times lie inside the clip and ranges are ordered.
for (const cue of [
  'cue 1.5s sound "late";',
  'cue 0.6s..0.4s event "hitbox";',
  'cue 0.5s..1.2s event "hitbox";',
]) {
  assert.ok(codesOf(cue).includes('asset.invalid-motion-key'), `${cue}: ${codesOf(cue)}`);
}

// R4-31: cues reach Bedrock sound/particle effects; what Minecraft cannot carry is reported.
const cued = compileCreature(
  motionOf(`${hold('head', 5)}
    cue 0.25s sound "step" at foot_l;
    cue 0.25s sound "cloth";
    cue 0.5s vfx "dust";
    cue 0.6s..0.7s event "hitbox" { damage = 3; };`),
  ['m'],
);
assert.ok(cued.ok, JSON.stringify(diagnosticCodes(cued)));
if (cued.ok) {
  const report = analyzeProjectAnimationCapabilities(cued.document, 'minecraft.bedrock');
  const adaptations = report.clips.flatMap((c) => c.exportAdaptations);
  assert.ok(adaptations.some((a) => a.disposition === 'omitted' && a.code === 'timeline_trigger'));
  assert.ok(adaptations.some((a) => a.disposition === 'converted' && a.code === 'sound_trigger'));

  // R4-33: the document contract mirrors the cue window check.
  const doc = JSON.parse(JSON.stringify(cued.document)) as {
    animations: Record<string, { cues: { time: number; endTime?: number }[] }>;
  };
  Object.values(doc.animations)[0]!.cues[0]!.time = 4;
  assert.equal(validateProjectDocument(doc).valid, false, 'cue past duration is invalid');

  const project = cued.project;
  const pending = (async () => {
    const bundle = await compileProjectBundleResolved(
      project,
      readExportAdapterInput({ target: 'bedrock', namespace: 'demo', modelPath: 'creature' }),
      { resolveBlob: async () => null },
    );
    const file = bundle.files.find((f) => f.kind === 'json' && f.path.endsWith('.animation.json'));
    assert.ok(file && file.kind === 'json', 'bedrock animation file');
    const anim = Object.values(
      (JSON.parse(file.text) as { animations: Record<string, Record<string, unknown>> }).animations,
    )[0]!;
    assert.deepEqual(anim.sound_effects, { '0.25': [{ effect: 'step' }, { effect: 'cloth' }] });
    assert.deepEqual(anim.particle_effects, { '0.5': { effect: 'dust' } });
    console.log('animation authoring semantics ok');
  })();
  const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
    .__ashfoxEngineTestPromises;
  if (Array.isArray(bucket)) bucket.push(pending);
} else {
  console.log('animation authoring semantics ok');
}
