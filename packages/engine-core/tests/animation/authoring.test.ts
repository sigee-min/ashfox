import assert from 'node:assert/strict';
import {
  compileProjectBundleResolved,
  parseGlbContainer,
  readExportAdapterInput,
  validateProjectDocument,
} from '../../src';
import { analyzeProjectAnimationCapabilities } from '../../src/animation/capability/project';
import { quatAngleDeg, quatFromEulerXyzDeg } from '../../src/animation/quat';
import type { Quat } from '../../src/animation/contract';
import type { Vec3 } from '../../src/model/identity';
import { normalizeMotionCues, type MotionCue } from '../../src/model/motion';
import { canonicalTextureBytes } from '../../src/export/texture';
import {
  channelOf,
  compileCreature,
  compileCreatureSource,
  creatureSource,
  diagnosticCodes,
  onlyClip,
} from './authorfixture';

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
  [`layer x { blend = 2; ${hold('head', 5)} }`, 'workspace.source.invalid-property'],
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
const inferred = creatureSource(motionOf('layer walk : biped_walk {}'), ['m'])
  .replaceAll('left_thigh', 'opal')
  .replaceAll('right_shin', 'jasper');
const autoWalk = compileCreatureSource(inferred);
assert.ok(autoWalk.ok, JSON.stringify(autoWalk.ok ? [] : autoWalk.diagnostics));
for (const id of ['opal', 'jasper'])
  assert.ok(channelOf(onlyClip(autoWalk.document), id, 'rotation'));
const missing = compileCreatureSource(
  inferred.replace(
    'joint opal { parent = pelvis; role=upper_limb;',
    'joint opal { parent = pelvis; role=digit;',
  ),
);
assert.ok(
  !missing.ok &&
    missing.diagnostics.some(
      (d) => d.code === 'asset.motion-target' && d.message.includes('thigh_l'),
    ),
);
const walk = compileCreature(motionOf(`layer walk : biped_walk { ${GAIT_MAP} }`), ['m']);
assert.ok(walk.ok, JSON.stringify(diagnosticCodes(walk)));
if (walk.ok) {
  const clip = onlyClip(walk.document);
  for (const joint of ['left_thigh', 'right_thigh', 'arm_l', 'torso', 'pelvis']) {
    const ch = channelOf(clip, joint, 'rotation');
    assert.ok(ch && ch.keys.length > 2, `gait animates mapped joint ${joint}`);
  }
  assert.ok(
    (clip.cues ?? []).some((c) => c.anchor === 'foot_r'),
    'footstep cue on foot_r',
  );
}
for (const [body, code] of [
  [
    'layer walk : biped_walk { thigh_l = absent; foot_l = leg_l; foot_r = leg_r; }',
    'asset.motion-target',
  ],
  [`layer walk : biped_walk { ${GAIT_MAP} frequency = 2; }`, 'workspace.source.invalid-property'],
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

const customWalk = compileCreature(
  motionOf(`layer walk : biped_walk {
    ${GAIT_MAP.replace('foot_l = leg_l', 'foot_l = none')}
    pelvis = none; footstep_sound = "soft_step"; left_foot_anchor = left_foot; right_foot_anchor = "foot_r";
  }`),
  ['m'],
);
assert.ok(customWalk.ok, JSON.stringify(diagnosticCodes(customWalk)));
const customClip = onlyClip(customWalk.document);
assert.equal(channelOf(customClip, 'pelvis', 'rotation'), undefined);
assert.equal(channelOf(customClip, 'pelvis', 'position'), undefined);
assert.deepEqual(
  customClip.cues?.map(({ name, anchor }) => [name, anchor]),
  [
    ['soft_step', 'left_foot'],
    ['soft_step', 'foot_r'],
  ],
);

for (const property of [
  'pelvis = 7',
  'torso = "torso"',
  'foot_l = false',
  'left_foot_anchor = 7',
  'right_foot_anchor = true',
  'left_foot_anchor = missing',
  'right_foot_anchor = none',
  'footstep_sound = 42',
  'footstep_sound = none',
]) {
  const mapping = property.startsWith('foot_l =')
    ? GAIT_MAP.replace('foot_l = leg_l;', '')
    : GAIT_MAP;
  const motion = motionOf(`layer walk : biped_walk { ${mapping} ${property}; }`);
  const result = compileCreature(motion, ['m']);
  assert.ok(!result.ok, property);
  const start = creatureSource(motion, ['m']).indexOf(property);
  assert.partialDeepStrictEqual(
    result.diagnostics,
    [
      {
        code: 'asset.invalid-property',
        source: { start: { offset: start }, end: { offset: start + property.length } },
      },
    ],
    property,
  );
}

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

// Cue semantics must not depend on whether a motion is baked.
const cueBody = `
    cue 1s event "boundary";
    cue 0.25s..0.5s event "window" at root { amount = 2; };
    cue 0.25s..0.75s event "window" at root { amount = 2; };
    cue 0.25s..0.5s event "window" at root { amount = 3; };
    cue 0.25s..0.5s event "window" at root { amount = 2; };
    cue 0.25s event "window" at root { amount = 2; };
    cue 0.25s event "window" at root;
    cue 0.25s sound "zeta" at root;
    cue 0.25s event "alpha";
    cue 0.2500001s event "window" at root;
    cue 0.2500002s event "window" at root;
    cue 0.0000004s event "boundary";
    cue 0s event "boundary";
    cue 0.9999999s..1s event "boundary";
`;
const expectedAuthored: readonly MotionCue[] = [
  { kind: 'event', time: 0, name: 'boundary' },
  { kind: 'event', time: 0.0000004, name: 'boundary' },
  {
    kind: 'event',
    time: 0.25,
    endTime: 0.5,
    name: 'window',
    anchor: 'root',
    payload: { amount: 2 },
  },
  {
    kind: 'event',
    time: 0.25,
    endTime: 0.75,
    name: 'window',
    anchor: 'root',
    payload: { amount: 2 },
  },
  {
    kind: 'event',
    time: 0.25,
    endTime: 0.5,
    name: 'window',
    anchor: 'root',
    payload: { amount: 3 },
  },
  {
    kind: 'event',
    time: 0.25,
    endTime: 0.5,
    name: 'window',
    anchor: 'root',
    payload: { amount: 2 },
  },
  { kind: 'event', time: 0.25, name: 'window', anchor: 'root', payload: { amount: 2 } },
  { kind: 'event', time: 0.25, name: 'window', anchor: 'root' },
  { kind: 'sound', time: 0.25, name: 'zeta', anchor: 'root' },
  { kind: 'event', time: 0.25, name: 'alpha' },
  { kind: 'event', time: 0.2500001, name: 'window', anchor: 'root' },
  { kind: 'event', time: 0.2500002, name: 'window', anchor: 'root' },
  { kind: 'event', time: 0.9999999, endTime: 1, name: 'boundary' },
  { kind: 'event', time: 1, name: 'boundary' },
];
// Generator identity covers every canonical field; payload map insertion order is not identity.
const generatedBase: MotionCue = {
  kind: 'event',
  time: 0.25,
  endTime: 0.5,
  name: 'window',
  anchor: 'root',
  payload: { amount: 2, enabled: true },
};
const generatedDistinct: readonly MotionCue[] = [
  generatedBase,
  { ...generatedBase, endTime: 0.75 },
  { ...generatedBase, payload: { amount: 3, enabled: true } },
  { ...generatedBase, time: 0.2500001 },
];
assert.deepEqual(
  normalizeMotionCues(
    [],
    [...generatedDistinct, { ...generatedBase, payload: { enabled: true, amount: 2 } }],
  ),
  generatedDistinct,
);
const expectedGait: readonly MotionCue[] = [
  { kind: 'sound', time: 0, name: 'footstep_default', anchor: 'foot_l' },
  { kind: 'sound', time: 0, name: 'footstep_default', anchor: 'foot_l' },
  { kind: 'sound', time: 0, name: 'footstep_default', anchor: 'foot_r' },
  { kind: 'sound', time: 0.5, name: 'footstep_default', anchor: 'foot_r', payload: { gain: 0.5 } },
  { kind: 'sound', time: 0.5, name: 'footstep_default', anchor: 'foot_r' },
  { kind: 'sound', time: 0.5, name: 'footstep_default', anchor: 'foot_l' },
];
const cueMotion = (name: string, body: string): string => `
  motion ${name} for Rig { duration = 1s; fps = 20; loop = once;
    track root.position { key 0s = (0u, 0u, 0u) linear; key 1s = (0u, 1u, 0u) linear; }
    ${body}
  }
`;
const cueMotions = [
  cueMotion('static_cues', cueBody),
  cueMotion('baked_cues', `${cueBody} layer extra : additive { ${hold('head', 10)} }`),
  cueMotion(
    'gait_cues',
    `
    cue 0.5s sound "footstep_default" at foot_r { gain = 0.5; };
    cue 0s sound "footstep_default" at foot_l;
    layer walk : biped_walk { ${GAIT_MAP} }
    layer repeat { gait biped_walk { ${GAIT_MAP} } }
    layer swapped { ${GAIT_MAP} gait = biped_walk; left_foot_anchor = foot_r; right_foot_anchor = foot_l; }
  `,
  ),
].join('\n');
const expectedByClip = new Map([
  ['static_cues', expectedAuthored],
  ['baked_cues', expectedAuthored],
  ['gait_cues', expectedGait],
]);

const verifyCueRoundtrip = async (): Promise<void> => {
  const compiled = compileCreature(cueMotions, [...expectedByClip.keys()]);
  assert.ok(compiled.ok, JSON.stringify(diagnosticCodes(compiled)));
  const clips = Object.values(compiled.document.animations);
  assert.equal(clips.length, expectedByClip.size);
  for (const clip of clips) {
    assert.deepEqual(clip.cues, expectedByClip.get(clip.name), `canonical ${clip.name}`);
  }

  const textures = new Map(
    Object.values(compiled.document.textures).map((texture) => [
      texture.source.key,
      {
        bytes: canonicalTextureBytes(compiled.document, texture),
        contentType: texture.source.contentType,
      },
    ]),
  );
  const bundle = await compileProjectBundleResolved(
    compiled.project,
    readExportAdapterInput({ target: 'glb', modelPath: 'creature' }),
    { resolveBlob: async (blob) => textures.get(blob.key) ?? null },
  );
  const file = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
  assert.ok(file?.kind === 'binary');
  const parsed = parseGlbContainer<{
    animations: { name: string; extras?: { ashfoxCues?: MotionCue[] } }[];
  }>(file.data);
  assert.ok(parsed);
  assert.equal(parsed.gltf.animations.length, expectedByClip.size);
  for (const animation of parsed.gltf.animations) {
    assert.deepEqual(
      animation.extras?.ashfoxCues,
      expectedByClip.get(animation.name),
      `GLB ${animation.name}`,
    );
  }
};
const cueRoundtrip = verifyCueRoundtrip();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(cueRoundtrip);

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
