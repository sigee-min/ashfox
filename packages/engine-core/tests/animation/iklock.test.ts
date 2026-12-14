import assert from 'node:assert/strict';
import { compileProjectBundleResolved, parseGlbContainer, readExportAdapterInput } from '../../src';
import { bakeClip } from '../../src/animation/bake';
import {
  mulQuat,
  quatAngleDeg,
  quatFromEulerXyzDeg,
  rotateVec3ByQuat,
  slerpQuat,
} from '../../src/animation/quat';
import type {
  ClipSpec,
  FootLockWindow,
  GaitSpec,
  LayerSpec,
  Quat,
  RigJoint,
} from '../../src/animation/contract';
import type { AnimationClip } from '../../src/model';
import type { Vec3 } from '../../src/model/identity';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { canonicalTextureBytes } from '../../src/export/texture';
import { channelOf, compileCreature, diagnosticCodes, onlyClip } from './authorfixture';

const IDENTITY: Quat = [0, 0, 0, 1];

const sampleQuat = (clip: AnimationClip, node: string, t: number): Quat => {
  const ch = channelOf(clip, node, 'rotation');
  if (!ch) return IDENTITY;
  const keys = ch.keys;
  const i = keys.findIndex((k, idx) => idx === keys.length - 1 || t <= keys[idx + 1]!.timeSeconds);
  const a = keys[i]!;
  const b = keys[Math.min(keys.length - 1, i + 1)]!;
  const span = b.timeSeconds - a.timeSeconds;
  const u = span > 1e-9 ? Math.max(0, Math.min(1, (t - a.timeSeconds) / span)) : 0;
  const q = (k: typeof a): Quat =>
    (k.quaternion as Quat | undefined) ??
    quatFromEulerXyzDeg(k.value.map(Number) as unknown as Vec3);
  return slerpQuat(q(a), q(b), u);
};

const sampleVec = (clip: AnimationClip, node: string, t: number): Vec3 => {
  const ch = channelOf(clip, node, 'position');
  if (!ch) return [0, 0, 0];
  const keys = ch.keys;
  const i = keys.findIndex((k, idx) => idx === keys.length - 1 || t <= keys[idx + 1]!.timeSeconds);
  const a = keys[i]!;
  const b = keys[Math.min(keys.length - 1, i + 1)]!;
  const span = b.timeSeconds - a.timeSeconds;
  const u = span > 1e-9 ? Math.max(0, Math.min(1, (t - a.timeSeconds) / span)) : 0;
  const av = a.value.map(Number);
  const bv = b.value.map(Number);
  return [0, 1, 2].map((k) => av[k]! + (bv[k]! - av[k]!) * u) as unknown as Vec3;
};

/** Forward kinematics of the left foot pivot (all rest rotations are identity). */
const leftFootWorld = (clip: AnimationClip, t: number): Vec3 => {
  const pelvisOffset = sampleVec(clip, 'pelvis', t);
  const pelvisRot = sampleQuat(clip, 'pelvis', t);
  const pelvis: Vec3 = [pelvisOffset[0], 8 + pelvisOffset[1], pelvisOffset[2]];
  const thighRot = mulQuat(pelvisRot, sampleQuat(clip, 'left_thigh', t));
  const shinRot = mulQuat(thighRot, sampleQuat(clip, 'left_shin', t));
  const hipOff = rotateVec3ByQuat([-2, 0, 0], pelvisRot);
  const knee = rotateVec3ByQuat([0, -4, 0], thighRot);
  const ankle = rotateVec3ByQuat([0, -4, 0], shinRot);
  return [0, 1, 2].map((k) => pelvis[k]! + hipOff[k]! + knee[k]! + ankle[k]!) as unknown as Vec3;
};

const KICK_TRACK = `
    track left_thigh.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.5s = (60deg, 0deg, 0deg) linear;
      key 1s = (0deg, 0deg, 0deg) linear;
    }`;

// R4-27: a rig ik_limb never rewrites a motion that does not opt in, on static or bake paths.
for (const bakeForcing of [
  '',
  'track pelvis.position { key 0s = (0u, 0u, 0u) smooth; key 1s = (0u, 0.5u, 0u) smooth; }',
]) {
  const compiled = compileCreature(
    `  motion kick for Rig { duration = 1s; fps = 20; loop = once; ${KICK_TRACK}\n    ${bakeForcing}\n  }`,
    ['kick'],
  );
  assert.ok(compiled.ok, JSON.stringify(diagnosticCodes(compiled)));
  if (!compiled.ok) continue;
  const clip = onlyClip(compiled.document);
  const kicked = sampleQuat(clip, 'left_thigh', 0.5);
  assert.ok(
    quatAngleDeg(kicked, quatFromEulerXyzDeg([60, 0, 0])) < 1,
    `authored kick survives (${bakeForcing ? 'bake' : 'static'} path)`,
  );
  assert.equal(channelOf(clip, 'right_thigh', 'rotation'), undefined, 'no IK on idle leg');
}

// R4-28: foot_lock windows are clip seconds, also past 1s in a 2s clip.
const plant = compileCreature(
  `  motion plant for Rig {
    duration = 2s; fps = 20; loop = once;
    track pelvis.position { key 0s = (0u, 0u, 0u) linear; key 2s = (0u, 0u, -4u) linear; }
    ik leg_l { foot_lock = 1.0s..1.6s; }
  }`,
  ['plant'],
);
assert.ok(plant.ok, JSON.stringify(diagnosticCodes(plant)));
if (plant.ok) {
  const clip = onlyClip(plant.document);
  const locked = [1.12, 1.3, 1.48].map((t) => leftFootWorld(clip, t));
  for (const p of locked) {
    const drift = Math.hypot(p[0] - locked[0]![0], p[1] - locked[0]![1], p[2] - locked[0]![2]);
    assert.ok(drift < 0.1, `foot stays planted inside the seconds window (drift ${drift})`);
  }
  const free = [0.2, 0.8].map((t) => leftFootWorld(clip, t));
  assert.ok(
    Math.abs(free[0]![2] - free[1]![2]) > 0.9,
    'foot follows the pelvis outside the window',
  );
}

// R4-28: windows must lie inside 0..duration in order; IK limbs must exist and be measurable.
for (const [ik, code] of [
  ['ik leg_l { foot_lock = 0.6s..0.2s; }', 'asset.invalid-motion-key'],
  ['ik leg_l { foot_lock = 0.5s..1.4s; }', 'asset.invalid-motion-key'],
  ['ik leg_x { foot_lock = 0.1s..0.2s; }', 'asset.invalid-property'],
] as const) {
  const bad = compileCreature(
    `  motion bad for Rig { duration = 1s; fps = 20; loop = once; ${KICK_TRACK}\n    ${ik}\n  }`,
    ['bad'],
  );
  assert.ok(diagnosticCodes(bad).includes(code), `${ik} -> ${code}: ${diagnosticCodes(bad)}`);
}

console.log('ik opt-in and foot lock seconds ok');

// Isolate the IK contribution from synthesized raw tracks, with both authored feet above ground.
const jointRoles: NonNullable<GaitSpec['joints']> = {
  pelvis: null,
  torso: null,
  thigh_l: null,
  shin_l: null,
  thigh_r: null,
  shin_r: null,
  arm_l: null,
  arm_r: null,
};
const gaitFeet = { foot_l: 'leg_l', foot_r: 'leg_r' };
const legJoints = ['left_thigh', 'left_shin', 'right_thigh', 'right_shin'] as const;
const leftMask = legJoints.slice(0, 2);
const gaitLayer = (
  id: string,
  stride: number,
  weight: number,
  kind: GaitSpec['kind'] = 'biped_walk',
): LayerSpec => ({
  id,
  mode: 'override',
  weight,
  gait: { kind, stride, lift: stride / 2, joints: jointRoles, feet: gaitFeet },
});
const a = gaitLayer('a', 2, 1);
const b = gaitLayer('b', 5, 1, 'biped_run');
const variant = (layer: LayerSpec, weight: number, mask?: readonly string[]): LayerSpec => ({
  ...layer,
  weight,
  mask,
});
const scenarios = {
  authored: [],
  zero: [variant(a, 0)],
  excluded: [variant(a, 1, ['pelvis'])],
  partial: [variant(a, 1, ['left_thigh'])],
  left: [variant(a, 1, leftMask)],
  a: [a],
  b: [b],
  quarter: [variant(a, 0.25)],
  half: [variant(a, 0.5)],
  additive: [{ ...variant(a, 0.5), mode: 'additive' as const }],
  ab: [variant(a, 0.25), variant(b, 0.5)],
  ba: [variant(b, 0.5), variant(a, 0.25)],
  trailingZero: [a, variant(b, 0)],
  trailingMasked: [a, variant(b, 1, ['pelvis'])],
  trailingFull: [a, b],
} satisfies Record<string, readonly LayerSpec[]>;

type Scenario = keyof typeof scenarios;
type Playback = (joint: string, time: number) => Quat;
type ScenarioPlayback = Record<Scenario, Playback>;
const authoredDegrees = (joint: string): Vec3 => [joint.endsWith('thigh') ? 40 : 10, 0, 0];
const authoredTracks = legJoints.map((jointId) => ({
  jointId,
  property: 'rotation' as const,
  keys: [0, 1].map((time) => ({ time, value: authoredDegrees(jointId) })),
}));
const jointAt = (id: string, parentId: string | null, restPosition: Vec3): RigJoint => ({
  id,
  parentId,
  restPosition,
  restRotation: IDENTITY,
  restScale: [1, 1, 1],
  role: 'upper_limb',
  limb: 'leg',
  side: 'none',
  channels: ['rotation'],
});
const fullWindow = [{ start: 0, end: 1 }];
const directSpec = (
  layers: readonly LayerSpec[],
  explicit?: readonly FootLockWindow[],
  hipY = 8,
): ClipSpec => ({
  id: 'gait',
  name: 'gait',
  duration: 1,
  fps: 20,
  loop: 'once',
  rig: {
    joints: ['left', 'right'].flatMap((side, i) => [
      jointAt(`${side}_thigh`, null, [i === 0 ? -2 : 2, hipY, 0]),
      jointAt(`${side}_shin`, `${side}_thigh`, [0, -4, 0]),
      jointAt(`${side}_foot`, `${side}_shin`, [0, -4, 0]),
    ]),
    ikLimbs: ['left', 'right'].map((side, i) => ({
      id: i === 0 ? gaitFeet.foot_l : gaitFeet.foot_r,
      chain: [`${side}_thigh`, `${side}_shin`],
      endEffectorId: `${side}_foot`,
      pole: [0, 0, -1],
      ground: 0,
      ...(explicit !== undefined && i === 0 ? { footLockWindows: explicit } : {}),
    })),
  },
  layers: [{ id: 'authored', mode: 'base', tracks: authoredTracks }, ...layers],
});

const sampleKeys = (keys: readonly { time: number; quat: Quat }[], time: number): Quat => {
  const idx = keys.findIndex((k) => k.time >= time);
  if (idx === 0) return keys[0]!.quat;
  if (idx < 0) return keys[keys.length - 1]!.quat;
  const [a, b] = [keys[idx - 1]!, keys[idx]!];
  return slerpQuat(a.quat, b.quat, (time - a.time) / (b.time - a.time));
};
const directPlayback = (
  layers: readonly LayerSpec[],
  explicit?: readonly FootLockWindow[],
  hipY = 8,
): Playback => {
  const spec = directSpec(layers, explicit, hipY);
  const baked = bakeClip(spec);
  assert.deepEqual(bakeClip(spec), baked, 'repeated bake is deterministic');
  return (joint, time) => {
    const keys = baked.channels.find((c) => c.jointId === joint && c.property === 'rotation')!.keys;
    return sampleKeys(
      keys.map((k) => {
        assert.equal(k.value.length, 4);
        return { time: k.time, quat: [k.value[0], k.value[1], k.value[2], k.value[3]!] };
      }),
      time,
    );
  };
};

const gaitSource = (layer: LayerSpec): string => {
  const mask = layer.mask ? `mask = [${layer.mask.join(', ')}];` : '';
  return `layer ${layer.id} : ${layer.gait!.kind} {
    mode = ${layer.mode}; weight = ${layer.weight}; ${mask}
    ${Object.keys(jointRoles)
      .map((role) => `${role} = none;`)
      .join(' ')}
    foot_l = leg_l; foot_r = leg_r;
    stride = ${layer.gait!.stride}u; lift = ${layer.gait!.lift}u;
  }`;
};
const compileGaitScenario = (layers: readonly LayerSpec[], explicit = '', hipY = 8) => {
  const tracks = authoredTracks
    .map(({ jointId }) => {
      const [deg] = authoredDegrees(jointId);
      return `track ${jointId}.rotation { key 0s = (${deg}deg, 0deg, 0deg) linear; key 1s = (${deg}deg, 0deg, 0deg) linear; }`;
    })
    .join('\n');
  const result = compileCreature(
    `motion gait for Rig { duration = 1s; fps = 20; loop = once;
    layer authored : base { ${tracks}
      track pelvis.position { key 0s = (0u, ${hipY - 8}u, 0u) linear; key 1s = (0u, ${hipY - 8}u, 0u) linear; }
    } ${layers.map(gaitSource).join('\n')} ${explicit}
  }`,
    ['gait'],
  );
  assert.ok(result.ok, JSON.stringify(diagnosticCodes(result)));
  return result.project;
};
const compareScenarios = (poses: ScenarioPlayback, label: string): void => {
  const close = (actual: Quat, expected: Quat, detail: string) => {
    assert.ok(
      quatAngleDeg(actual, expected) < 0.6,
      `${label} ${detail}: ${quatAngleDeg(actual, expected)}deg`,
    );
  };
  for (const joint of legJoints) {
    for (const time of [0, 0.25, 0.5, 0.75, 1]) {
      const authored = poses.authored(joint, time);
      const fullA = poses.a(joint, time);
      const fullB = poses.b(joint, time);
      const at = (scenario: Scenario) => poses[scenario](joint, time);
      const check = (scenario: Scenario, expected: Quat) =>
        close(at(scenario), expected, `${scenario}/${joint}/${time}`);
      close(authored, quatFromEulerXyzDeg(authoredDegrees(joint)), 'authored');
      for (const off of ['zero', 'excluded', 'partial'] as const) check(off, authored);
      check('left', joint.startsWith('left') ? fullA : authored);
      check('quarter', slerpQuat(authored, fullA, 0.25));
      check('half', slerpQuat(authored, fullA, 0.5));
      check('additive', at('half'));
      check('ab', slerpQuat(slerpQuat(authored, fullA, 0.25), fullB, 0.5));
      check('ba', slerpQuat(slerpQuat(authored, fullB, 0.5), fullA, 0.25));
      check('trailingZero', fullA);
      check('trailingMasked', fullA);
      check('trailingFull', fullB);
    }
    assert.ok(
      quatAngleDeg(poses.authored(joint, 0.5), poses.a(joint, 0.5)) > 5,
      `${label}: active gait must change ${joint}`,
    );
  }
  assert.ok(
    quatAngleDeg(poses.a('left_thigh', 0.75), poses.b('left_thigh', 0.75)) > 5,
    `${label}: distinct gait goals`,
  );
};
const mapScenarios = <T>(make: (layers: readonly LayerSpec[]) => T): Record<Scenario, T> => {
  // Object.fromEntries cannot retain the closed keys, so fill the typed record via its exact entries.
  return Object.fromEntries(
    Object.entries(scenarios).map(([key, layers]) => [key, make(layers)]),
  ) as Record<Scenario, T>;
};
compareScenarios(mapScenarios(directPlayback), 'direct bake');
const compiledScenarios = mapScenarios(compileGaitScenario);
const canonicalPlayback =
  (project: ReturnType<typeof compileGaitScenario>): Playback =>
  (joint, time) =>
    sampleQuat(onlyClip(project.document), joint, time);
compareScenarios(
  Object.fromEntries(
    Object.entries(compiledScenarios).map(([key, project]) => [key, canonicalPlayback(project)]),
  ) as ScenarioPlayback,
  'canonical compile',
);

// A disabled gait must not suppress, borrow, or override an independently authored IK window.
const explicitSource = 'ik leg_l { foot_lock = 0s..1s; }';
const explicitCanonical = (layers: readonly LayerSpec[]) =>
  canonicalPlayback(compileGaitScenario(layers, explicitSource));
for (const playback of [
  (layers: readonly LayerSpec[]) => directPlayback(layers, fullWindow),
  explicitCanonical,
]) {
  const explicit = playback([]);
  assert.ok(
    quatAngleDeg(explicit('left_shin', 0.5), quatFromEulerXyzDeg(authoredDegrees('left_shin'))) > 5,
    'explicit foot lock must influence the authored pose',
  );
  for (const layer of [variant(a, 0), variant(a, 1, ['pelvis'])]) {
    const disabled = playback([layer]);
    for (const joint of legJoints) {
      assert.ok(
        quatAngleDeg(disabled(joint, 0.5), explicit(joint, 0.5)) < 0.01,
        `explicit lock unchanged: ${joint}`,
      );
    }
  }
}

// Even a sinking authored limb must not activate IK via an inactive gait layer.
// An empty, explicitly authored IK block independently enables ground correction.
for (const playback of [
  (layers: readonly LayerSpec[], explicit: boolean) =>
    directPlayback(layers, explicit ? [] : undefined, 4),
  (layers: readonly LayerSpec[], explicit: boolean) =>
    canonicalPlayback(compileGaitScenario(layers, explicit ? 'ik leg_l {}' : '', 4)),
]) {
  const authored = quatFromEulerXyzDeg(authoredDegrees('left_shin'));
  const groundCorrected = playback([], true)('left_shin', 0.5);
  assert.ok(
    quatAngleDeg(authored, groundCorrected) > 5,
    'empty explicit IK corrects ground penetration',
  );
  for (const layers of [[], [variant(a, 0)], [variant(a, 1, ['pelvis'])]]) {
    assert.ok(
      quatAngleDeg(playback(layers, false)('left_shin', 0.5), authored) < 0.01,
      'inactive gait does not ground-correct',
    );
    assert.ok(
      quatAngleDeg(playback(layers, true)('left_shin', 0.5), groundCorrected) < 0.01,
      'inactive gait preserves explicit ground correction',
    );
  }
}

const glbPlayback = async (project: ReturnType<typeof compileGaitScenario>): Promise<Playback> => {
  const textures = new Map(
    Object.values(project.document.textures).map((t) => [
      t.source.key,
      {
        bytes: canonicalTextureBytes(project.document, t),
        contentType: t.source.contentType,
      },
    ]),
  );
  const bundle = await compileProjectBundleResolved(
    project,
    readExportAdapterInput({ target: 'glb', modelPath: 'creature' }),
    {
      resolveBlob: async (blob) => textures.get(blob.key) ?? null,
    },
  );
  const file = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
  assert.ok(file?.kind === 'binary');
  const parsed = parseGlbContainer<GltfDocument>(file.data);
  assert.ok(parsed);
  const { gltf, binChunk } = parsed;
  const view = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
  const read = (index: number, components: number): number[][] => {
    const acc = gltf.accessors![index]!;
    const start = (gltf.bufferViews![acc.bufferView]!.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    assert.ok(acc.componentType === 5126 || (acc.componentType === 5122 && acc.normalized));
    const stride = acc.componentType === 5126 ? 4 : 2;
    return Array.from({ length: acc.count }, (_, i) =>
      Array.from({ length: components }, (_, k) => {
        const offset = start + (i * components + k) * stride;
        return stride === 4
          ? view.getFloat32(offset, true)
          : Math.max(-1, view.getInt16(offset, true) / 32767);
      }),
    );
  };
  return (joint, time) => {
    const node = gltf.nodes.findIndex((n) => n.name === joint);
    assert.ok(node >= 0, `GLB node ${joint}`);
    const anim = gltf.animations![0]!;
    const channel = anim.channels.find(
      (c) => c.target.node === node && c.target.path === 'rotation',
    );
    assert.ok(channel, `GLB rotation ${joint}`);
    const sampler = anim.samplers[channel.sampler]!;
    const times = read(sampler.input, 1);
    const quats = read(sampler.output, 4);
    return sampleKeys(
      times.map(([t], i) => ({
        time: t!,
        quat: [quats[i]![0]!, quats[i]![1]!, quats[i]![2]!, quats[i]![3]!],
      })),
      time,
    );
  };
};
const testTargets = async () => {
  const entries = await Promise.all(
    Object.entries(compiledScenarios).map(async ([key, project]) => [
      key,
      await glbPlayback(project),
    ]),
  );
  compareScenarios(Object.fromEntries(entries) as ScenarioPlayback, 'GLB playback');
};
const pendingGaitTargets = testTargets();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pendingGaitTargets);
