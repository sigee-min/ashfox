import assert from 'node:assert/strict';
import { decimateQuatSamples, decimateVec3Samples } from '../../src/animation/bake';
import type { BakedClip, Quat } from '../../src/animation/contract';
import { isDeathCollapseClip, pinDeathAnimationsToGround } from '../../src/animation/deathPin';
import {
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from '../../src/animation/numericChannel';
import {
  IDENTITY_QUAT,
  mulQuat,
  quatFromAxisAngle,
  quatFromEulerXyzDeg,
  rotateVec3ByQuat,
  slerpQuat,
} from '../../src/animation/quat';
import { collectSceneSkinBounds } from '../../src/animation/skinBounds';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { evaluateHardMotionGates } from '../../src/audit/model/motionGates';
import { add3 } from '../../src/math/vec3';
import type { ChannelId, ClipId, EntityId, KeyframeId, Vec3 } from '../../src/model/identity';
import type { AnimationClip, TransformChannel } from '../../src/model/motion';
import type { BoneNode, PlaneNode } from '../../src/model/scene';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';

const FACE_OFF = { enabled: false, textureId: null } as const;
const IDENTITY_XFORM = {
  position: [0, 0, 0] as Vec3,
  pivot: [0, 0, 0] as Vec3,
  rotation: [0, 0, 0] as Vec3,
  scale: [1, 1, 1] as Vec3,
};

const makeBone = (id: string, parentId: string | null, pivot: Vec3): BoneNode => ({
  id: id as EntityId,
  name: id,
  kind: 'bone',
  parentId: parentId as EntityId | null,
  visible: true,
  transform: { ...IDENTITY_XFORM, pivot },
});

const makePlane = (
  id: string,
  parentId: string,
  size: readonly [number, number],
  pivot: Vec3,
  position: Vec3 = [0, 0, 0],
): PlaneNode => ({
  id: id as EntityId,
  name: id,
  kind: 'plane',
  parentId: parentId as EntityId,
  visible: true,
  size,
  basis: { uAxis: [1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, 1], orientation: 'normal' },
  sidedness: 'double',
  coverageId: 'body',
  faces: { front: FACE_OFF, back: FACE_OFF },
  transform: { ...IDENTITY_XFORM, pivot, position },
});

const sampleVec3Ch = (ch: TransformChannel | undefined, t: number): Vec3 =>
  ch
    ? ((sampleComposedNumericTransformChannel(ch, t, { restValue: [0, 0, 0] }) as Vec3 | null) ?? [
        0, 0, 0,
      ])
    : [0, 0, 0];

const sampleQuatCh = (ch: TransformChannel | undefined, t: number): Quat =>
  ch ? (sampleComposedQuaternionChannel(ch, t, [0, 0, 0]) ?? IDENTITY_QUAT) : IDENTITY_QUAT;

const verifyPinnedDeath = (pelvisHeightU: number, dropU: number, label: string): void => {
  const root = makeBone('root', null, [0, 0, 0]);
  const pelvis = makeBone('pelvis', 'root', [0, pelvisHeightU, 0]);
  const leftLeg = makeBone('left_leg', 'pelvis', [0, pelvisHeightU, 0]);
  // Torso flank centered on pelvis + articulated leg reaching down to y = 0 at rest pose
  const torso = makePlane('torso', 'pelvis', [6, 4], [0, 0, 0], [-3, pelvisHeightU - 2, 0]);
  const foot = makePlane('foot', 'left_leg', [1, 2], [0, 0, 0], [-0.5, 0, 0]);
  const clip: AnimationClip = {
    id: `death_${label}` as ClipId,
    name: 'quad_death',
    durationSeconds: 1.0,
    fps: 30,
    loop: 'hold_on_last_frame',
    triggers: {},
    channels: {
      pelvis_pos: {
        id: 'pelvis_pos' as ChannelId,
        targetNodeId: pelvis.id,
        property: 'position',
        keys: [
          { id: 'p0' as KeyframeId, timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
          {
            id: 'p1' as KeyframeId,
            timeSeconds: 0.7,
            value: [0, dropU, 0],
            interpolation: 'linear',
          },
          {
            id: 'p2' as KeyframeId,
            timeSeconds: 1.0,
            value: [0, dropU, 0],
            interpolation: 'linear',
          },
        ],
      },
      pelvis_rot: {
        id: 'pelvis_rot' as ChannelId,
        targetNodeId: pelvis.id,
        property: 'rotation',
        keys: [
          {
            id: 'r0' as KeyframeId,
            timeSeconds: 0,
            value: [0, 0, 0],
            quaternion: IDENTITY_QUAT,
            interpolation: 'linear',
          },
          {
            id: 'r1' as KeyframeId,
            timeSeconds: 0.7,
            value: [0, 0, 86],
            quaternion: quatFromAxisAngle([0, 0, 1], (86 * Math.PI) / 180),
            interpolation: 'linear',
          },
          {
            id: 'r2' as KeyframeId,
            timeSeconds: 1.0,
            value: [0, 0, 86],
            quaternion: quatFromAxisAngle([0, 0, 1], (86 * Math.PI) / 180),
            interpolation: 'linear',
          },
        ],
      },
    },
  };

  const pinned = pinDeathAnimationsToGround(
    [root, pelvis, leftLeg],
    [torso, foot],
    { [clip.id]: clip },
    decimateVec3Samples,
    decimateQuatSamples,
  );
  const outClip = pinned[clip.id]!;
  const posCh = outClip.channels.pelvis_pos;
  const rotCh = outClip.channels.pelvis_rot;
  const legRotCh = Object.values(outClip.channels).find(
    (c) => c.targetNodeId === leftLeg.id && c.property === 'rotation',
  );
  const torsoPts: readonly Vec3[] = [
    [-3, -2, 0],
    [3, -2, 0],
    [-3, 2, 0],
    [3, 2, 0],
  ];
  const legPts: readonly Vec3[] = [
    [-0.5, -pelvisHeightU, 0],
    [0.5, -pelvisHeightU, 0],
    [-0.5, -pelvisHeightU + 2, 0],
    [0.5, -pelvisHeightU + 2, 0],
  ];

  let globalMinY = Infinity;
  let maxPelvisY = -Infinity;
  for (let i = 0; i <= 40; i += 1) {
    const t = i / 40;
    const dPos = sampleVec3Ch(posCh, t);
    const p: Vec3 = [dPos[0], pelvisHeightU + dPos[1], dPos[2]];
    const q = sampleQuatCh(rotCh, t);
    const legQ = mulQuat(q, sampleQuatCh(legRotCh, t));
    maxPelvisY = Math.max(maxPelvisY, p[1]);
    for (const lp of torsoPts) {
      globalMinY = Math.min(globalMinY, add3(p, rotateVec3ByQuat(lp, q))[1]);
    }
    for (const lp of legPts) {
      globalMinY = Math.min(globalMinY, add3(p, rotateVec3ByQuat(lp, legQ))[1]);
    }
  }
  assert.ok(globalMinY >= -0.25, `${label}: floor penetration minY=${globalMinY}u (< -0.25u)`);
  assert.ok(
    maxPelvisY <= pelvisHeightU + 0.32,
    `${label}: pelvis rose above rest+0.32u: ${maxPelvisY} > ${pelvisHeightU + 0.32}`,
  );

  const endDPos = sampleVec3Ch(posCh, 1.0);
  const endP: Vec3 = [endDPos[0], pelvisHeightU + endDPos[1], endDPos[2]];
  const endQ = sampleQuatCh(rotCh, 1.0);
  const endMinCoreY = Math.min(...torsoPts.map((lp) => add3(endP, rotateVec3ByQuat(lp, endQ))[1]));
  assert.ok(
    endMinCoreY >= -0.16 && endMinCoreY <= 0.65,
    `${label}: final minCoreY=${endMinCoreY}u outside [-0.16u, 0.65u]`,
  );
};

// Short wolf/fox skeleton (10.5u) with insufficient drop (-2.0u), tall horse (16u) with -2.0u, and sunk clip (-12.0u)
verifyPinnedDeath(10.5, -2.0, 'floating_fox');
verifyPinnedDeath(16.0, -2.0, 'floating_horse');
verifyPinnedDeath(12.0, -12.0, 'sunk_biped');

// Stage 1 core grounding + Stage 2 limb sprawl: downward arm must not prop pelvis in the air or penetrate floor.
{
  const root = makeBone('root', null, [0, 0, 0]);
  const pelvis = makeBone('pelvis', 'root', [0, 12, 0]);
  const chest = makeBone('chest', 'pelvis', [0, 16, 0]);
  const leftArm = makeBone('left_arm', 'chest', [-4, 16, 0]);
  const torso = makePlane('chest_box', 'chest', [6, 6], [0, 16, 0]);
  const armGeom = makePlane('arm_box', 'left_arm', [1, 8], [-4, 12, 0]);
  const clip: AnimationClip = {
    id: 'stilt_death' as ClipId,
    name: 'biped_death_front',
    durationSeconds: 1.0,
    fps: 30,
    loop: 'hold_on_last_frame',
    triggers: {},
    channels: {
      pelvis_pos: {
        id: 'pelvis_pos' as ChannelId,
        targetNodeId: pelvis.id,
        property: 'position',
        keys: [
          { id: 'sp0' as KeyframeId, timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
          { id: 'sp1' as KeyframeId, timeSeconds: 0.8, value: [0, -6, 0], interpolation: 'linear' },
          { id: 'sp2' as KeyframeId, timeSeconds: 1.0, value: [0, -6, 0], interpolation: 'linear' },
        ],
      },
      pelvis_rot: {
        id: 'pelvis_rot' as ChannelId,
        targetNodeId: pelvis.id,
        property: 'rotation',
        keys: [
          { id: 'sr0' as KeyframeId, timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
          {
            id: 'sr1' as KeyframeId,
            timeSeconds: 0.8,
            value: [-86, 0, 0],
            interpolation: 'linear',
          },
          {
            id: 'sr2' as KeyframeId,
            timeSeconds: 1.0,
            value: [-86, 0, 0],
            interpolation: 'linear',
          },
        ],
      },
      arm_rot: {
        id: 'arm_rot' as ChannelId,
        targetNodeId: leftArm.id,
        property: 'rotation',
        keys: [
          { id: 'sa0' as KeyframeId, timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
          { id: 'sa1' as KeyframeId, timeSeconds: 0.8, value: [86, 0, 0], interpolation: 'linear' },
          { id: 'sa2' as KeyframeId, timeSeconds: 1.0, value: [86, 0, 0], interpolation: 'linear' },
        ],
      },
    },
  };
  const pinned = pinDeathAnimationsToGround(
    [root, pelvis, chest, leftArm],
    [torso, armGeom],
    { [clip.id]: clip },
    decimateVec3Samples,
    decimateQuatSamples,
  );
  const out = pinned[clip.id]!;
  const endPelvisY = 12 + sampleVec3Ch(out.channels.pelvis_pos, 1.0)[1];
  assert.ok(endPelvisY <= 4.5, `stilt arm propped pelvis up at y=${endPelvisY}u`);
  assert.ok(
    out.channels['stilt_death:left_arm:rotation'] || out.channels.arm_rot,
    'missing arm channel',
  );
}

// Token-boundary classification: match widened death/collapse verbs on hold_on_last_frame only.
assert.equal(isDeathCollapseClip('soldier_salute', 'hold_on_last_frame'), false);
assert.equal(isDeathCollapseClip('radiator_idle', 'hold_on_last_frame'), false);
assert.equal(isDeathCollapseClip('biped_death_front', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('biped_death_back', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('wizard_death_slump', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('mounted_death', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('boss_collapse', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('topple', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('die_forward', 'hold_on_last_frame'), true);
assert.equal(isDeathCollapseClip('quad_death', 'loop'), false);
assert.equal(slerpQuat(IDENTITY_QUAT, IDENTITY_QUAT, 0.5)[3], 1);

// Plane basis skips transform.rotation during rest-world skin bound extraction.
const pelvisBone: BoneNode = {
  id: 'pelvis' as EntityId,
  name: 'pelvis',
  kind: 'bone',
  parentId: null,
  visible: true,
  transform: { position: [0, 0, 0], pivot: [0, 8, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
};
const faceOff = { enabled: false, textureId: null } as const;
const basisPlane: PlaneNode = {
  id: 'fin_plane' as EntityId,
  name: 'fin_plane',
  kind: 'plane',
  parentId: pelvisBone.id,
  visible: true,
  size: [2, 8],
  basis: { uAxis: [1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, 1], orientation: 'normal' },
  sidedness: 'double',
  coverageId: 'fin',
  faces: { front: faceOff, back: faceOff },
  // Basis already places vAxis=+Y in world [8, 16]; hint rotation must not double-flip to [0, 8].
  transform: { position: [0, 0, 0], pivot: [0, 0, 0], rotation: [180, 0, 0], scale: [1, 1, 1] },
};
const basisDeathClip: AnimationClip = {
  id: 'basis_death' as ClipId,
  name: 'quad_death',
  durationSeconds: 1.0,
  fps: 30,
  loop: 'hold_on_last_frame',
  triggers: {},
  channels: {
    pelvis_pos: {
      id: 'pelvis_pos' as ChannelId,
      targetNodeId: pelvisBone.id,
      property: 'position',
      keys: [
        { id: 'k0' as KeyframeId, timeSeconds: 0, value: [0, 8, 0], interpolation: 'linear' },
        { id: 'k1' as KeyframeId, timeSeconds: 1, value: [0, 0, 0], interpolation: 'linear' },
      ],
    },
  },
};
const pinnedBasis = pinDeathAnimationsToGround(
  [pelvisBone],
  [basisPlane],
  { basis_death: basisDeathClip },
  decimateVec3Samples,
  decimateQuatSamples,
);
const endBasisY = pinnedBasis.basis_death!.channels.pelvis_pos!.keys.at(-1)!.value[1] as number;
assert.ok(
  Math.abs(endBasisY) < 0.1,
  `plane.basis double-rotated: expected endY~0, got ${endBasisY}`,
);

// Showcase creatures pass tightened core grounding, no-penetration, and zero mid-clip levitation gates.
{
  const targetCreatures = [
    'adventurer_ranger',
    'halberdier',
    'sellsword_footman',
    'crossbow_mercenary',
    'hedge_wizard',
    'war_horse',
    'tabby_cat',
    'timber_wolf',
    'brown_bear',
    'goblin_wolf_rider',
    'goblin_war_totem',
  ];
  const showcaseRes = sliceShowcaseWorkspaceCached({ models: targetCreatures });
  for (const name of targetCreatures) {
    const prod = showcaseRes.products.find((p) => p.kind === 'model' && p.entry.entryName === name);
    assert.ok(prod && prod.kind === 'model', `Missing showcase creature ${name}`);
    const model = prod.model;
    const nodes = Object.values(model.scene.nodes);
    const bones = nodes.filter((n): n is BoneNode => n.kind === 'bone');
    const scene = analyzeSceneGeometry(model.scene, model.textures);
    const skinBounds = collectSceneSkinBounds(bones, nodes);
    const clips: BakedClip[] = Object.values(model.animations).map((c) => ({
      id: c.id,
      name: c.name,
      duration: c.durationSeconds,
      fps: c.fps,
      loop: c.loop === 'loop' ? 'loop' : 'once',
      loopMode: c.loop,
      channels: Object.values(c.channels).map((ch) => ({
        jointId: ch.targetNodeId,
        property: ch.property,
        keys: ch.keys.map((k) => {
          const vec: Vec3 = [
            typeof k.value[0] === 'number' ? k.value[0] : 0,
            typeof k.value[1] === 'number' ? k.value[1] : 0,
            typeof k.value[2] === 'number' ? k.value[2] : 0,
          ];
          return {
            time: k.timeSeconds,
            value: ch.property === 'rotation' ? (k.quaternion ?? quatFromEulerXyzDeg(vec)) : vec,
            interpolation: k.interpolation === 'step' ? ('step' as const) : ('linear' as const),
          };
        }),
      })),
      cues: c.cues ?? [],
      sampledFrames: Math.max(2, Math.round(c.durationSeconds * c.fps)),
    }));
    const joints = bones.map((b) => ({
      id: b.id,
      parentId: b.parentId,
      role: 'body' as const,
      channels: ['position' as const, 'rotation' as const, 'scale' as const],
      restPosition: b.transform.pivot,
      restRotation: quatFromEulerXyzDeg(b.transform.rotation),
      restScale: b.transform.scale,
    }));
    const failures = evaluateHardMotionGates({
      clips,
      joints,
      model,
      obbs: scene.obbs,
      skinBounds,
    });
    const groundFails = failures.filter((f) =>
      /death_ground_contact|death_ground_contact_core|death_mid_levitation/.test(f),
    );
    assert.deepEqual(
      groundFails,
      [],
      `${name} failed death ground gates: ${JSON.stringify(groundFails)}`,
    );
  }
}

console.log('death pin pass ok');
