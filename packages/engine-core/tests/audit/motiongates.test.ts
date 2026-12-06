import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  bakeClip,
  compileDirectoryWorkspace,
  evaluateMotionQuality,
  virtualLibrarySpecifierFromPath,
  type BakedClip,
  type ClipSpec,
  type DirectoryFile,
} from '../../src';
import type { RigJoint, SkinBonePoints } from '../../src/animation/contract';
import { decimateQuatSamples, decimateVec3Samples } from '../../src/animation/bake';
import { pinDeathAnimationsToGround } from '../../src/animation/deathPin';
import type { ClipId, ChannelId, EntityId, KeyframeId, Vec3 } from '../../src/model/identity';
import type { AnimationClip, AnimationVec3 } from '../../src/model/motion';
import type { BoneNode, PlaneNode } from '../../src/model/scene';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { poseBonesAt, buildChannelLookup, transformObb } from '../../src/audit/model/poseObb';
import { sampleComposedQuaternionChannel } from '../../src/animation/numericChannel';
import { IDENTITY_QUAT, quatAngleDeg, quatFromEulerXyzDeg } from '../../src/animation/quat';

const repoRoot = path.resolve(__dirname, '../../../..');

const loadStdLibs = (
  dir = path.join(repoRoot, 'library/std'),
  rel = '',
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) loadStdLibs(full, next, out);
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};

const walkShowcase = (dir: string, relRoot = ''): DirectoryFile[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (!relRoot && e.name === 'packs') return [];
    const rel = relRoot ? `${relRoot}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    return e.isDirectory()
      ? walkShowcase(full, rel)
      : e.name.endsWith('.ashfox')
        ? [{ path: rel, source: fs.readFileSync(full, 'utf8') }]
        : [];
  });

const makeQuadJoints = (): readonly RigJoint[] => [
  {
    id: 'pelvis',
    parentId: null,
    role: 'pelvis',
    channels: ['position', 'rotation'],
    restPosition: [0, 10, 0],
    restRotation: IDENTITY_QUAT,
    restScale: [1, 1, 1],
  },
  {
    id: 'front_left_lower',
    parentId: 'pelvis',
    role: 'leg',
    channels: ['rotation'],
    restPosition: [-2, -5, -4],
    restRotation: IDENTITY_QUAT,
    restScale: [1, 1, 1],
    mirror: 'front_right_lower',
  },
  {
    id: 'front_right_lower',
    parentId: 'pelvis',
    role: 'leg',
    channels: ['rotation'],
    restPosition: [2, -5, -4],
    restRotation: IDENTITY_QUAT,
    restScale: [1, 1, 1],
    mirror: 'front_left_lower',
  },
  {
    id: 'back_left_hock',
    parentId: 'pelvis',
    role: 'leg',
    channels: ['rotation'],
    restPosition: [-2, -5, 4],
    restRotation: IDENTITY_QUAT,
    restScale: [1, 1, 1],
    mirror: 'back_right_hock',
  },
  {
    id: 'back_right_hock',
    parentId: 'pelvis',
    role: 'leg',
    channels: ['rotation'],
    restPosition: [2, -5, 4],
    restRotation: IDENTITY_QUAT,
    restScale: [1, 1, 1],
    mirror: 'back_left_hock',
  },
  {
    id: 'back_left_paw',
    parentId: 'back_left_hock',
    role: 'leg',
    channels: ['rotation'],
    restPosition: [0, -5, 0],
    restRotation: IDENTITY_QUAT,
    restScale: [1, 1, 1],
    mirror: 'back_right_paw',
  },
];

// 1. Rotation continuity gate rejects >35 deg jump and >1800 deg/s velocity, allows step.
{
  const joints = makeQuadJoints();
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
  const report = evaluateMotionQuality({ clips: [jumpClip], joints });
  assert.equal(report.passed, false);
  assert.ok(report.deductions.some((d) => d.includes('rotation_continuity')));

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
  const stepReport = evaluateMotionQuality({ clips: [stepClip], joints });
  assert.equal(
    stepReport.deductions.some((d) => d.includes('rotation_continuity')),
    false,
  );
}

// 2. Death clip gate rejects pelvis upward pop and floating final pose; passes pinned bakeClip.
{
  const joints = makeQuadJoints();
  const skinBounds: readonly SkinBonePoints[] = [{ boneId: 'pelvis', localPoints: [[0, -10, 0]] }];
  const badDeath: BakedClip = {
    id: 'bad_death',
    name: 'bad_death',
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
  const badReport = evaluateMotionQuality({ clips: [badDeath], joints, skinBounds });
  assert.equal(badReport.passed, false);
  assert.ok(badReport.deductions.some((d) => d.includes('death_pelvis_pop')));
  assert.ok(badReport.deductions.some((d) => d.includes('death_ground_contact')));

  const saluteClip: BakedClip = { ...badDeath, id: 'soldier_salute', name: 'soldier_salute' };
  const saluteReport = evaluateMotionQuality({ clips: [saluteClip], joints, skinBounds });
  assert.equal(
    saluteReport.deductions.some((d) => d.includes('death_')),
    false,
    `soldier_salute misclassified as death: ${JSON.stringify(saluteReport.deductions)}`,
  );

  const pelvisBone: BoneNode = {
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
  const unpinnedDeath: AnimationClip = {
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
          { id: 'gd0' as KeyframeId, timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
          { id: 'gd1' as KeyframeId, timeSeconds: 1, value: [0, -3.5, 0], interpolation: 'linear' },
        ],
      },
    },
  };
  const pinnedMap = pinDeathAnimationsToGround(
    [pelvisBone],
    [pelvisPlane],
    { good_death: unpinnedDeath },
    decimateVec3Samples,
    decimateQuatSamples,
  );
  const pinnedDeath = pinnedMap.good_death!;
  const bakedDeath: BakedClip = {
    id: pinnedDeath.id,
    name: pinnedDeath.name,
    duration: pinnedDeath.durationSeconds,
    fps: pinnedDeath.fps,
    loop: 'once',
    loopMode: pinnedDeath.loop,
    channels: Object.values(pinnedDeath.channels).map((ch) => ({
      jointId: ch.targetNodeId,
      property: ch.property,
      keys: ch.keys.map((k) => ({
        time: k.timeSeconds,
        value: [
          (typeof k.value[0] === 'number' ? k.value[0] : 0) +
            (ch.property === 'position' ? pelvisBone.transform.pivot[0] : 0),
          (typeof k.value[1] === 'number' ? k.value[1] : 0) +
            (ch.property === 'position' ? pelvisBone.transform.pivot[1] : 0),
          (typeof k.value[2] === 'number' ? k.value[2] : 0) +
            (ch.property === 'position' ? pelvisBone.transform.pivot[2] : 0),
        ] as Vec3,
        interpolation: k.interpolation === 'step' ? ('step' as const) : ('linear' as const),
      })),
    })),
    cues: [],
    sampledFrames: 24,
  };
  const goodReport = evaluateMotionQuality({ clips: [bakedDeath], joints, skinBounds });
  assert.equal(
    goodReport.deductions.some((d) => d.includes('death_')),
    false,
    JSON.stringify(goodReport.deductions),
  );
}

// 3. Quadruped gait gate rejects hyperextended hock, asymmetric trot, and floating feet.
{
  const joints = makeQuadJoints();
  const badTrot: BakedClip = {
    id: 'bad_trot',
    name: 'quad_trot',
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
  const skinBounds: readonly SkinBonePoints[] = [
    { boneId: 'back_left_paw', localPoints: [[0, 2.5, 0]] },
  ];
  const badReport = evaluateMotionQuality({ clips: [badTrot], joints, skinBounds });
  assert.equal(badReport.passed, false);
  assert.ok(badReport.deductions.some((d) => d.includes('quad_swing_flexion')));
  assert.ok(badReport.deductions.some((d) => d.includes('quad_symmetry')));
  assert.ok(badReport.deductions.some((d) => d.includes('quad_ground_contact')));
}

const toNumVec3 = (v: AnimationVec3): Vec3 => [
  typeof v[0] === 'number' ? v[0] : 0,
  typeof v[1] === 'number' ? v[1] : 0,
  typeof v[2] === 'number' ? v[2] : 0,
];

// 4. All 6 showcase quadrupeds pass all hard motion audit gates & bipeds pass death pinning + sprint smoothness.
{
  const showcaseDir = path.join(repoRoot, 'showcase');
  const ws = compileDirectoryWorkspace(
    fs.readFileSync(path.join(showcaseDir, '.ashfoxworkspace'), 'utf8'),
    walkShowcase(showcaseDir),
    loadStdLibs(),
  );
  assert.equal(ws.ok, true);
  if (!ws.ok) throw new Error('unreachable');

  for (const name of [
    'red_fox',
    'fox_scout',
    'timber_wolf',
    'war_horse',
    'brown_bear',
    'tabby_cat',
  ]) {
    const prod = ws.products.find((p) => p.kind === 'model' && p.entry.entryName === name);
    assert.ok(prod && prod.kind === 'model', `missing ${name}`);
    const scene = analyzeSceneGeometry(prod.model.scene, prod.model.textures);
    const clips: BakedClip[] = Object.values(prod.model.animations).map((c) => ({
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
    const report = evaluateMotionQuality({
      clips,
      model: prod.model,
      obbs: scene.obbs,
    });
    assert.equal(
      report.passed,
      true,
      `${name} motion audit failed (${report.score}): ${JSON.stringify(report.deductions)}`,
    );
  }

  for (const [modelName, deathClips] of [
    ['adventurer_ranger', ['biped_death_front', 'biped_death_back']],
    ['goblin_raider', ['biped_death_front']],
  ] as const) {
    const prod = ws.products.find((p) => p.kind === 'model' && p.entry.entryName === modelName);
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
    if (modelName === 'adventurer_ranger') {
      const sprint = Object.values(prod.model.animations).find((a) => a.name === 'biped_sprint');
      assert.ok(sprint);
      const armCh = Object.values(sprint.channels).find(
        (c) => c.targetNodeId === 'left_arm' && c.property === 'rotation',
      );
      assert.ok(armCh && armCh.keys.length >= 2);
      const steps = Math.max(2, Math.round(sprint.durationSeconds * Math.max(60, sprint.fps)));
      let prev = sampleComposedQuaternionChannel(armCh, 0, [0, 0, 0]);
      for (let i = 1; i <= steps; i += 1) {
        const curr = sampleComposedQuaternionChannel(
          armCh,
          (i / steps) * sprint.durationSeconds,
          [0, 0, 0],
        );
        assert.ok(prev && curr);
        const deg = quatAngleDeg(prev, curr);
        assert.ok(
          deg <= 15,
          `biped_sprint left_arm frame=${i} jump=${deg.toFixed(2)}deg (> 15deg)`,
        );
        prev = curr;
      }
    }
  }
}

console.log('motion gates audit tests ok');
