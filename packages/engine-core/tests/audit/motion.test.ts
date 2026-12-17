import assert from 'node:assert/strict';
import {
  IDENTITY_TRANSFORM,
  bakeClip,
  evaluateMotionQuality,
  type AnimationClip,
  type BakedClip,
  type ClipSpec,
  type ProjectDocument,
} from '../../src';
import { decimateQuatSamples, decimateVec3Samples } from '../../src/animation/bake';
import type { RigJoint, RigSpec, SkinBonePoints } from '../../src/animation/contract';
import { pinDeathAnimationsToGround } from '../../src/animation/deathPin';
import { sampleComposedQuaternionChannel } from '../../src/animation/numericChannel';
import { IDENTITY_QUAT, quatAngleDeg, quatFromEulerXyzDeg } from '../../src/animation/quat';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { buildChannelLookup, poseBonesAt, transformObb } from '../../src/audit/model/poseObb';
import type { ChannelId, ClipId, EntityId, KeyframeId, Vec3 } from '../../src/model/identity';
import type { AnimationVec3 } from '../../src/model/motion';
import type { BoneNode, PlaneNode } from '../../src/model/scene';
import { createProjectDocument } from '../../src/project/create';
import { evaluateAnimationReadiness } from '../../src/readiness/animation';
import { evaluateProductionReadiness } from '../../src/readiness/evaluate';
import { createSceneProject } from '../helpers';
import { compileActors } from '../support/actors';
import { auditModel } from '../support/showcasecache';

const makeJoint = (
  id: string,
  parentId: string | null,
  role: RigJoint['role'],
  restPosition: Vec3,
  extra: Partial<RigJoint> = {},
): RigJoint => ({
  id,
  parentId,
  role,
  channels: ['rotation'],
  restPosition,
  restRotation: IDENTITY_QUAT,
  restScale: [1, 1, 1],
  ...extra,
});

const toNumVec3 = (v: AnimationVec3): Vec3 => [
  typeof v[0] === 'number' ? v[0] : 0,
  typeof v[1] === 'number' ? v[1] : 0,
  typeof v[2] === 'number' ? v[2] : 0,
];

const testMotionQualityAndAdversarial = (): void => {
  const rig: RigSpec = {
    joints: [
      makeJoint('pelvis', null, 'hips', [0, 8, 0], {
        side: 'none',
        channels: ['position', 'rotation'],
      }),
      makeJoint('torso', 'pelvis', 'chest', [0, 4, 0]),
      makeJoint('head', 'torso', 'head', [0, 4, 0]),
      makeJoint('thigh_l', 'pelvis', 'upper_limb', [-2, 0, 0], { limb: 'leg', side: 'left' }),
      makeJoint('shin_l', 'thigh_l', 'lower_limb', [0, -4, 0], { limb: 'leg', side: 'left' }),
      makeJoint('thigh_r', 'pelvis', 'upper_limb', [2, 0, 0], { limb: 'leg', side: 'right' }),
      makeJoint('shin_r', 'thigh_r', 'lower_limb', [0, -4, 0], { limb: 'leg', side: 'right' }),
      makeJoint('shoulder_l', 'torso', 'upper_limb', [-3, 3, 0], { limb: 'arm', side: 'left' }),
      makeJoint('shoulder_r', 'torso', 'upper_limb', [3, 3, 0], {
        limb: 'arm',
        side: 'right',
        mirror: 'shoulder_l',
      }),
    ],
    chains: [{ id: 'spine', joints: ['torso', 'head'] }],
  };

  const idleSpec: ClipSpec = {
    id: 'idle',
    name: 'idle',
    purpose: 'rest',
    duration: 1.6,
    fps: 30,
    loop: 'loop',
    rig,
    layers: [
      {
        id: 'breath',
        mode: 'base',
        waves: [
          {
            jointId: 'pelvis',
            property: 'position',
            axis: 'y',
            spec: { kind: 'breath', period: 1.6, amp: 0.45 },
          },
          {
            jointId: 'torso',
            property: 'rotation',
            axis: 'x',
            spec: { kind: 'breath', period: 1.6, amp: 8 },
          },
        ],
      },
    ],
    secondaries: [
      { id: 'head_sec', targetKind: 'joint', targetId: 'head', stiffness: 15, damping: 0.35 },
    ],
  };
  const runSpec: ClipSpec = {
    id: 'run',
    name: 'run',
    duration: 0.64,
    fps: 30,
    loop: 'loop',
    rig,
    layers: [
      {
        id: 'gait',
        mode: 'base',
        gait: {
          joints: {
            pelvis: 'pelvis',
            torso: 'torso',
            thigh_l: 'thigh_l',
            thigh_r: 'thigh_r',
            shin_l: 'shin_l',
            shin_r: 'shin_r',
            arm_l: 'shoulder_l',
            arm_r: 'shoulder_r',
          },
          feet: { foot_l: 'left_leg', foot_r: 'right_leg' },
          kind: 'biped_run',
          bounce: 1.4,
          footstepSound: 'step_dirt',
        },
      },
    ],
    secondaries: [
      { id: 'head_sec', targetKind: 'joint', targetId: 'head', stiffness: 14, damping: 0.32 },
    ],
    cues: [{ kind: 'vfx', time: 0.32, name: 'dust_puff', anchor: 'foot_r' }],
  };

  const richReport = evaluateMotionQuality({
    clips: [bakeClip(idleSpec), bakeClip(runSpec)],
    joints: rig.joints,
    chains: rig.chains,
    footPositions: {
      left: [
        { time: 0, pos: [0, 0, 0], grounded: true },
        { time: 0.25, pos: [0, 0, 0.02], grounded: true },
        { time: 0.45, pos: [0, 2.5, 3], grounded: false },
      ],
    },
  });
  assert.equal(
    richReport.passed,
    true,
    `rich motion should pass: ${JSON.stringify(richReport.deductions)}`,
  );
  assert.ok(richReport.score >= 82, `expected high score for rich motion, got ${richReport.score}`);

  // Adversarial robotic linear triangle wave + loop hitch + pinned root + sliding feet.
  const robotKeys = [
    { time: 0, value: quatFromEulerXyzDeg([0, 0, 0]), interpolation: 'linear' as const },
    { time: 0.5, value: quatFromEulerXyzDeg([15, 0, 0]), interpolation: 'linear' as const },
    { time: 1.0, value: quatFromEulerXyzDeg([1, 0, 0]), interpolation: 'linear' as const },
  ];
  const badReport = evaluateMotionQuality({
    clips: [
      {
        id: 'robot',
        name: 'walk',
        duration: 1.0,
        fps: 20,
        loop: 'loop',
        sampledFrames: 3,
        cues: [],
        channels: [
          { jointId: 'torso', property: 'rotation', keys: robotKeys },
          { jointId: 'head', property: 'rotation', keys: robotKeys },
        ],
      },
    ],
    joints: rig.joints,
    chains: rig.chains,
    footPositions: {
      left: [
        { time: 0, pos: [0, -0.9, 0], grounded: true },
        { time: 0.5, pos: [0, -0.8, 3.5], grounded: true },
      ],
    },
  });
  assert.equal(badReport.passed, false);
  assert.ok(badReport.score < 55, `expected low score for robot clip, got ${badReport.score}`);
  for (const key of [
    'motion.loopContinuity',
    'motion.weightAndRoot',
    'motion.groundContact',
    'motion.timingContrast',
  ]) {
    assert.ok(
      badReport.deductions.some((d) => d.includes(key)),
      `expected deduction ${key}`,
    );
  }
};

const testIdleCarrierAndLoopClosure = (): void => {
  // Idle carrier readiness: empty helper bone must fail; visible subtree or cube passes.
  const base = createSceneProject();
  const project: ProjectDocument = {
    ...base,
    scene: {
      ...base.scene,
      nodes: {
        ...base.scene.nodes,
        'bone-socket': {
          id: 'bone-socket',
          kind: 'bone',
          name: 'socket',
          parentId: 'bone-root',
          transform: { ...IDENTITY_TRANSFORM, pivot: [0, 8, 0] },
          visible: true,
        },
      },
    },
  };
  const idleOn = (targetNodeId: string): AnimationClip => ({
    id: 'idle',
    name: 'idle',
    durationSeconds: 1,
    fps: 20,
    loop: 'loop',
    triggers: {},
    channels: {
      sway: {
        id: 'sway',
        targetNodeId,
        property: 'rotation',
        keys: [
          { id: 'k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
          { id: 'k1', timeSeconds: 0.5, value: [0, 0, 5], interpolation: 'linear' },
          { id: 'k2', timeSeconds: 1, value: [0, 0, 0], interpolation: 'linear' },
        ],
      },
    },
  });
  const idleCodes = (target: string) =>
    evaluateProductionReadiness({ ...project, animations: { idle: idleOn(target) } }).findings.map(
      (f) => f.code,
    );
  assert.ok(idleCodes('bone-socket').includes('production.idle_channels_missing'));
  assert.ok(!idleCodes('bone-root').includes('production.idle_channels_missing'));
  assert.ok(!idleCodes('cube-body').includes('production.idle_channels_missing'));

  // Full-turn 360deg rotation closes loop & idle; open 90deg idle fails.
  const fullTurnClip = (id: string, name: string): AnimationClip => ({
    id,
    name,
    durationSeconds: 2,
    fps: 20,
    loop: 'loop',
    triggers: {},
    channels: {
      spin: {
        id: 'spin',
        targetNodeId: 'node-body',
        property: 'rotation',
        keys: [
          { id: 'k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
          { id: 'k1', timeSeconds: 1, value: [0, 180, 0], interpolation: 'linear' },
          { id: 'k2', timeSeconds: 2, value: [0, 360, 0], interpolation: 'linear' },
        ],
      },
    },
  });
  const loopDoc: ProjectDocument = {
    ...createProjectDocument({
      id: 'project-loop',
      name: 'loop_closure',
      revision: 'revision-1',
      createdAt: '2026-12-03T00:00:00.000Z',
    }),
    animations: { idle: fullTurnClip('idle', 'idle'), spin: fullTurnClip('spin', 'spin') },
  };
  const codes = evaluateAnimationReadiness(loopDoc, new Set(['node-body'])).findings.map(
    (f) => `${f.code}:${f.clipIds?.join(',') ?? ''}`,
  );
  assert.ok(!codes.includes('production.animation_loop_invalid:spin'));
  assert.ok(!codes.includes('production.idle_loop_invalid:idle'));

  const openIdle: AnimationClip = {
    ...fullTurnClip('idle', 'idle'),
    channels: {
      spin: {
        ...fullTurnClip('idle', 'idle').channels.spin!,
        keys: [
          { id: 'k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
          { id: 'k1', timeSeconds: 2, value: [0, 90, 0], interpolation: 'linear' },
        ],
      },
    },
  };
  assert.ok(
    evaluateAnimationReadiness(
      { ...loopDoc, animations: { idle: openIdle } },
      new Set(['node-body']),
    ).findings.some((f) => f.code === 'production.idle_loop_invalid'),
  );
};

const testMotionGatesAndActors = (): void => {
  const joints: readonly RigJoint[] = [
    makeJoint('pelvis', null, 'hips', [0, 10, 0], {
      locomotion: 'quadruped',
      side: 'none',
      channels: ['position', 'rotation'],
    }),
    makeJoint('front_left_lower', 'pelvis', 'lower_limb', [-2, -5, -4], {
      limb: 'leg',
      side: 'left',
      pair: 'front',
      mirror: 'front_right_lower',
    }),
    makeJoint('front_right_lower', 'pelvis', 'lower_limb', [2, -5, -4], {
      limb: 'leg',
      side: 'right',
      pair: 'front',
      mirror: 'front_left_lower',
    }),
    makeJoint('back_left_hock', 'pelvis', 'lower_limb', [-2, -5, 4], {
      limb: 'leg',
      side: 'left',
      pair: 'back',
      mirror: 'back_right_hock',
    }),
    makeJoint('back_right_hock', 'pelvis', 'lower_limb', [2, -5, 4], {
      limb: 'leg',
      side: 'right',
      pair: 'back',
      mirror: 'back_left_hock',
    }),
    makeJoint('back_left_paw', 'back_left_hock', 'end_limb', [0, -5, 0], {
      limb: 'leg',
      side: 'left',
      pair: 'back',
      mirror: 'back_right_paw',
    }),
  ];

  // 1. Rotation continuity rejects >35deg jump / >1800deg/s, allows step.
  const jumpClip: BakedClip = {
    id: 'jump_flip',
    name: 'arm_flip',
    duration: 1.0,
    fps: 24,
    loop: 'loop',
    channels: [
      {
        jointId: 'pelvis',
        property: 'rotation',
        keys: [
          { time: 0, value: quatFromEulerXyzDeg([0, 0, 0]), interpolation: 'linear' },
          { time: 0.04, value: quatFromEulerXyzDeg([170, 0, 0]), interpolation: 'linear' },
          { time: 1.0, value: quatFromEulerXyzDeg([0, 0, 0]), interpolation: 'linear' },
        ],
      },
    ],
    cues: [],
    sampledFrames: 24,
  };
  const jumpReport = evaluateMotionQuality({ clips: [jumpClip], joints });
  assert.equal(jumpReport.passed, false);
  assert.ok(jumpReport.deductions.some((d) => d.includes('rotation_continuity')));
  const stepClip: BakedClip = {
    ...jumpClip,
    id: 'step_ok',
    channels: [
      {
        jointId: 'pelvis',
        property: 'rotation',
        keys: [
          { time: 0, value: quatFromEulerXyzDeg([0, 0, 0]), interpolation: 'step' },
          { time: 0.04, value: quatFromEulerXyzDeg([170, 0, 0]), interpolation: 'step' },
          { time: 1.0, value: quatFromEulerXyzDeg([0, 0, 0]), interpolation: 'linear' },
        ],
      },
    ],
  };
  assert.equal(
    evaluateMotionQuality({ clips: [stepClip], joints }).deductions.some((d) =>
      d.includes('rotation_continuity'),
    ),
    false,
  );

  // 2. Death gate: rejects upward pop & floating final pose, ignores action clips, passes pinned death.
  const skinBounds: readonly SkinBonePoints[] = [{ boneId: 'pelvis', localPoints: [[0, -10, 0]] }];
  const badDeath: BakedClip = {
    id: 'bad_death',
    name: 'bad_death',
    purpose: 'collapse',
    duration: 1.0,
    fps: 24,
    loop: 'once',
    loopMode: 'hold_on_last_frame',
    channels: [
      {
        jointId: 'pelvis',
        property: 'position',
        keys: [
          { time: 0, value: [0, 10, 0], interpolation: 'linear' },
          { time: 0.2, value: [0, 10.8, 0], interpolation: 'linear' },
          { time: 1.0, value: [0, 12.0, 0], interpolation: 'linear' },
        ],
      },
    ],
    cues: [],
    sampledFrames: 24,
  };
  const badDeathRep = evaluateMotionQuality({ clips: [badDeath], joints, skinBounds });
  assert.equal(badDeathRep.passed, false);
  assert.ok(badDeathRep.deductions.some((d) => d.includes('death_pelvis_pop')));
  assert.ok(badDeathRep.deductions.some((d) => d.includes('death_ground_contact')));
  assert.equal(
    evaluateMotionQuality({
      clips: [{ ...badDeath, purpose: 'action', id: 'soldier_salute', name: 'soldier_salute' }],
      joints,
      skinBounds,
    }).deductions.some((d) => d.includes('death_')),
    false,
  );

  const pelvisBone: BoneNode = {
    role: 'hips',
    id: 'pelvis' as EntityId,
    name: 'pelvis',
    kind: 'bone',
    parentId: null,
    visible: true,
    transform: { position: [0, 0, 0], pivot: [0, 10, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
  };
  const faceOff = { enabled: false, textureId: null } as const;
  const pelvisPlane: PlaneNode = {
    id: 'pelvis_plane' as EntityId,
    name: 'pelvis_plane',
    kind: 'plane',
    parentId: pelvisBone.id,
    visible: true,
    size: [2, 10],
    basis: { uAxis: [1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, 1], orientation: 'normal' },
    sidedness: 'double',
    coverageId: 'body',
    faces: { front: faceOff, back: faceOff },
    transform: { position: [0, 0, 0], pivot: [0, -5, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
  };
  const pinnedDeath = pinDeathAnimationsToGround(
    [pelvisBone],
    [pelvisPlane],
    {
      good_death: {
        id: 'good_death' as ClipId,
        name: 'good_death',
        durationSeconds: 1.0,
        fps: 24,
        loop: 'hold_on_last_frame',
        triggers: {},
        channels: {
          pelvis_pos: {
            id: 'pelvis_pos' as ChannelId,
            targetNodeId: pelvisBone.id,
            property: 'position',
            keys: [
              {
                id: 'gd0' as KeyframeId,
                timeSeconds: 0,
                value: [0, 0, 0],
                interpolation: 'linear',
              },
              {
                id: 'gd1' as KeyframeId,
                timeSeconds: 1,
                value: [0, -3.5, 0],
                interpolation: 'linear',
              },
            ],
          },
        },
      },
    },
    { good_death: 'collapse' },
    decimateVec3Samples,
    decimateQuatSamples,
  ).good_death!;
  const bakedDeath: BakedClip = {
    id: pinnedDeath.id,
    name: pinnedDeath.name,
    purpose: 'collapse',
    duration: pinnedDeath.durationSeconds,
    fps: pinnedDeath.fps,
    loop: 'once',
    loopMode: pinnedDeath.loop,
    channels: Object.values(pinnedDeath.channels).map((ch) => ({
      jointId: ch.targetNodeId,
      property: ch.property,
      keys: ch.keys.map((k) => {
        const v = toNumVec3(k.value);
        return {
          time: k.timeSeconds,
          value: (ch.property === 'position'
            ? [
                v[0] + pelvisBone.transform.pivot[0],
                v[1] + pelvisBone.transform.pivot[1],
                v[2] + pelvisBone.transform.pivot[2],
              ]
            : v) as Vec3,
          interpolation: k.interpolation === 'step' ? ('step' as const) : ('linear' as const),
        };
      }),
    })),
    cues: [],
    sampledFrames: 24,
  };
  assert.equal(
    evaluateMotionQuality({ clips: [bakedDeath], joints, skinBounds }).deductions.some((d) =>
      d.includes('death_'),
    ),
    false,
  );

  // 3. Quadruped gait gate rejects hyperextended hock, asymmetric trot, and floating feet (name-invariant).
  const badTrot: BakedClip = {
    id: 'bad_trot',
    name: 'quad_trot',
    purpose: 'symmetric_stride',
    duration: 0.76,
    fps: 24,
    loop: 'loop',
    channels: [
      {
        jointId: 'back_left_hock',
        property: 'rotation',
        keys: [
          { time: 0, value: quatFromEulerXyzDeg([28, 0, 0]), interpolation: 'linear' },
          { time: 0.38, value: quatFromEulerXyzDeg([8, 0, 0]), interpolation: 'linear' },
          { time: 0.76, value: quatFromEulerXyzDeg([28, 0, 0]), interpolation: 'linear' },
        ],
      },
      {
        jointId: 'back_right_hock',
        property: 'rotation',
        keys: [
          { time: 0, value: quatFromEulerXyzDeg([-42, 0, 0]), interpolation: 'linear' },
          { time: 0.38, value: quatFromEulerXyzDeg([-42, 0, 0]), interpolation: 'linear' },
          { time: 0.76, value: quatFromEulerXyzDeg([-42, 0, 0]), interpolation: 'linear' },
        ],
      },
    ],
    cues: [],
    sampledFrames: 20,
  };
  const pawBounds: readonly SkinBonePoints[] = [
    { boneId: 'back_left_paw', localPoints: [[0, 2.5, 0]] },
  ];
  const badTrotRep = evaluateMotionQuality({ clips: [badTrot], joints, skinBounds: pawBounds });
  const alias = (id: string) => 'opal' + joints.findIndex((j) => j.id === id);
  const renamedRep = evaluateMotionQuality({
    clips: [
      {
        ...badTrot,
        channels: badTrot.channels.map((ch) => ({ ...ch, jointId: alias(ch.jointId) })),
      },
    ],
    joints: joints.map((j) => ({
      ...j,
      id: alias(j.id),
      parentId: j.parentId && alias(j.parentId),
      mirror: j.mirror && alias(j.mirror),
    })),
    skinBounds: pawBounds.map((b) => ({ ...b, boneId: alias(b.boneId) })),
  });
  assert.deepEqual(
    renamedRep.deductions,
    badTrotRep.deductions.map((d) =>
      joints.reduce((msg, j) => msg.replaceAll(j.id, alias(j.id)), d),
    ),
  );
  assert.equal(badTrotRep.passed, false);
  assert.ok(badTrotRep.deductions.some((d) => d.includes('quad_ground_contact')));
};

const testStandardActorsMotion = (): void => {
  // 4. Standard quadruped gaits and biped proportions.
  const products = compileActors();
  const quadrupeds = products.filter((p) =>
    Object.values(p.model.animations).some((c) => c.name === 'quad_walk'),
  );
  assert.equal(quadrupeds.length, 3);
  for (const prod of quadrupeds) {
    const scene = analyzeSceneGeometry(prod.model.scene, prod.model.textures);
    const clips: BakedClip[] = Object.values(prod.model.animations).map((c) => ({
      id: c.id,
      name: c.name,
      purpose: prod.telemetry?.motionPurposes?.[c.id],
      duration: c.durationSeconds,
      fps: c.fps,
      loop: c.loop === 'loop' ? 'loop' : 'once',
      loopMode: c.loop,
      channels: Object.values(c.channels).map((ch) => ({
        jointId: ch.targetNodeId,
        property: ch.property,
        keys: ch.keys.map((k) => {
          const vec = toNumVec3(k.value);
          return {
            time: k.timeSeconds,
            value: ch.property === 'rotation' ? quatFromEulerXyzDeg(vec) : vec,
            interpolation: k.interpolation === 'step' ? ('step' as const) : ('linear' as const),
          };
        }),
      })),
      cues: c.cues ?? [],
      sampledFrames: Math.max(2, Math.round(c.durationSeconds * c.fps)),
    }));
    const rep = evaluateMotionQuality({ clips, model: auditModel(prod), obbs: scene.obbs });
    assert.equal(
      rep.passed,
      true,
      `${prod.model.name} failed (${rep.score}): ${JSON.stringify(rep.deductions)}`,
    );
  }

  for (const [modelName, deathClips] of [
    ['bipedskeleton', ['biped_death_front', 'biped_death_back']],
    ['goblinbipedskeleton', ['biped_death_front']],
  ] as const) {
    const prod = products.find((p) => p.kind === 'model' && p.entry.entryName === modelName);
    assert.ok(prod && prod.kind === 'model', `missing ${modelName}`);
    const scene = analyzeSceneGeometry(prod.model.scene, prod.model.textures);
    const restW = poseBonesAt(prod.model.scene.nodes, new Map(), 0);
    for (const clipName of deathClips) {
      const clip = Object.values(prod.model.animations).find((a) => a.name === clipName);
      assert.ok(clip, `${modelName} missing ${clipName}`);
      const posed = poseBonesAt(
        prod.model.scene.nodes,
        buildChannelLookup(clip),
        clip.durationSeconds,
      );
      let finalMinY = Infinity;
      for (const obb of scene.obbs) {
        for (const pt of transformObb(obb, restW, posed).corners) {
          if (pt[1] < finalMinY) finalMinY = pt[1];
        }
      }
      assert.ok(
        finalMinY >= -0.16 && finalMinY <= 0.48,
        `${modelName}::${clipName} finalMinY=${finalMinY.toFixed(2)}u`,
      );
    }
    if (modelName === 'bipedskeleton') {
      const sprint = Object.values(prod.model.animations).find((a) => a.name === 'biped_sprint')!;
      const armCh = Object.values(sprint.channels).find(
        (c) => c.targetNodeId === 'left_arm' && c.property === 'rotation',
      )!;
      assert.ok(armCh.keys.length >= 2);
      const steps = Math.max(2, Math.round(sprint.durationSeconds * Math.max(60, sprint.fps)));
      let prev = sampleComposedQuaternionChannel(armCh, 0, [0, 0, 0])!;
      for (let i = 1; i <= steps; i += 1) {
        const curr = sampleComposedQuaternionChannel(
          armCh,
          (i / steps) * sprint.durationSeconds,
          [0, 0, 0],
        )!;
        const deg = quatAngleDeg(prev, curr);
        assert.ok(
          deg <= 15,
          `biped_sprint left_arm frame=${i} jump=${deg.toFixed(2)}deg (> 15deg)`,
        );
        prev = curr;
      }
    }
  }
};

testMotionQualityAndAdversarial();
testIdleCarrierAndLoopClosure();
testMotionGatesAndActors();
testStandardActorsMotion();
console.log('motion quality, readiness and gates audit ok');
