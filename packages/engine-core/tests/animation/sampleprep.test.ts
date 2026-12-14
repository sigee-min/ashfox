import assert from 'node:assert/strict';
import type {
  BakedChannel,
  BakedClip,
  ClipSpec,
  CurveSpec,
  RigJoint,
  TransformKeyframe,
  WaveSpec,
} from '../../src/animation/contract';
import { bakeClip } from '../../src/animation/bake';
import { prepareVec3Curve } from '../../src/animation/curves';
import { evaluateLayerStack, prepareLayerEvaluator } from '../../src/animation/layers';
import {
  prepareBakedChannels,
  sampleComposedNumericTransformChannel,
  sampleNumericTransformChannel,
} from '../../src/animation/numericChannel';
import { evaluateMotionQuality } from '../../src/audit/model/motion';
import { IDENTITY_QUAT } from '../../src/animation/quat';
import type { TransformChannel, Vec3 } from '../../src/model';

const SMOOTH: CurveSpec = { kind: 'smooth' };

const joint = (id: string, parentId: string | null, mirror?: string): RigJoint => ({
  id,
  parentId,
  role: id === 'pelvis' || id === 'root' ? 'root' : 'prop',
  channels: ['position', 'rotation', 'scale'],
  restPosition: [0, 0, 0],
  restRotation: IDENTITY_QUAT,
  restScale: [1, 1, 1],
  ...(mirror ? { mirror } : {}),
});

const countWave = (spec: WaveSpec, onEval: () => void): WaveSpec =>
  new Proxy(spec, {
    get(target, prop, receiver) {
      if (prop === 'amp') onEval();
      return Reflect.get(target, prop, receiver);
    },
  });

const countedKey = (
  time: number,
  val: Vec3,
  onRead: () => void,
  curve?: CurveSpec,
): TransformKeyframe => ({
  time,
  ...(curve ? { curve } : {}),
  get value(): Vec3 {
    onRead();
    return val;
  },
});

const smoothTriplet = (a: Vec3, b: Vec3, c: Vec3, tMid = 0.5, tEnd = 1): TransformKeyframe[] => [
  { time: 0, value: a, curve: SMOOTH },
  { time: tMid, value: b, curve: SMOOTH },
  { time: tEnd, value: c, curve: SMOOTH },
];

// 1. Prepared Vec3 curves read source keys once and stay immutable under mutation.
const verifyPreparedCurves = (): void => {
  let vecReads = 0;
  const mutTuple: [number, number, number] = [0, 8, -4];
  const rawVecs = [
    countedKey(1, [2, 0, 4], () => (vecReads += 1), SMOOTH),
    countedKey(0, [0, 0, 0], () => (vecReads += 1), SMOOTH),
    countedKey(0.5, mutTuple, () => (vecReads += 1), SMOOTH),
  ];
  const sampleVec = prepareVec3Curve(rawVecs, [0, 0, 0], false, 1);
  assert.equal(vecReads, 3);

  mutTuple[1] = 999;
  rawVecs.reverse();
  for (let i = 0; i <= 60; i += 1) {
    const t = i / 60;
    const v = sampleVec(t);
    assert.ok(v[1] >= -1e-6 && v[1] <= 8 + 1e-6, `source mutation leaked at t=${t}`);
  }
  assert.equal(vecReads, 3, 'vec3 keys re-read during sampling');
  const peak = sampleVec(0.5);
  assert.ok(
    Math.abs(peak[0]) < 1e-5 && Math.abs(peak[1] - 8) < 1e-5 && Math.abs(peak[2] + 4) < 1e-5,
  );

  const cubic: { kind: CurveSpec['kind']; params: number[] } = {
    kind: 'cubic',
    params: [0.25, 0.1, 0.25, 1],
  };
  const linear: { kind: CurveSpec['kind'] } = { kind: 'linear' };
  const keys: TransformKeyframe[] = [
    { time: 0, value: [0, 0, 0], curve: cubic },
    { time: 0.5, value: [1, 2, 3], curve: linear },
    { time: 1, value: [2, 3, 4] },
  ];
  const sampled = prepareVec3Curve(keys, [0, 0, 0]);
  const cubicBefore = sampled(0.125);
  const linearBefore = sampled(0.625);
  cubic.params.splice(0, 4, 0.8, 0, 1, 0.1);
  linear.kind = 'smooth';
  assert.deepEqual(
    sampled(0.125),
    cubicBefore,
    'aliased cubic params cannot change prepared easing',
  );
  assert.deepEqual(
    sampled(0.625),
    linearBefore,
    'curve-kind mutation cannot change prepared tangents',
  );
  const changed = prepareVec3Curve(keys, [0, 0, 0]);
  assert.notDeepEqual(changed(0.125), cubicBefore);
  assert.notDeepEqual(changed(0.625), linearBefore);
  Reflect.set(sampled(0), '0', 999);
  assert.deepEqual(sampled(0), [0, 0, 0]);
};

// 2. Layer evaluator prepares tracks/poses once and never evaluates unrelated waves.
const buildWaveClip = (counts: Record<string, number>): ClipSpec => {
  const bump = (key: string) => () => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  return {
    id: 'prep_layers',
    name: 'Prep Layers',
    duration: 1,
    fps: 60,
    loop: 'loop',
    rig: {
      joints: [
        joint('root', null),
        joint('pelvis', 'root'),
        joint('chest', 'pelvis'),
        joint('head', 'chest'),
        joint('left_wing', 'chest'),
        joint('right_wing', 'chest', 'left_wing'),
        joint('tail_a', 'pelvis'),
        joint('tail_b', 'tail_a'),
      ],
    },
    poses: [0, 1, 2].map((i) => ({
      id: `p${i}`,
      joints: {
        chest: {
          get position(): Vec3 {
            counts.pPos! += 1;
            return [0, i * 0.5, 0];
          },
          get rotationDeg(): Vec3 {
            counts.pRot! += 1;
            return [i * 10, 0, 0];
          },
          get scale(): Vec3 {
            counts.pScl! += 1;
            return [1, 1 + i * 0.05, 1];
          },
        },
      },
    })),
    layers: [
      {
        id: 'base',
        mode: 'base',
        mirrorMode: 'antiphase',
        tracks: [
          {
            jointId: 'left_wing',
            property: 'position',
            keys: [0.5, 0, 1].map((t) => countedKey(t, [t, t * 2, 0], bump('pos'), SMOOTH)),
          },
          {
            jointId: 'left_wing',
            property: 'scale',
            keys: [1, 0, 0.5].map((t) => countedKey(t, [1, 1 + t * 0.2, 1], bump('scl'), SMOOTH)),
          },
          {
            jointId: 'head',
            property: 'rotation',
            keys: [0, 1].map((t) => countedKey(t, [0, t * 270, 0], bump('rot'))),
          },
        ],
        poseKeys: [
          { time: 1, poseId: 'p2', curve: SMOOTH },
          { time: 0, poseId: 'p0', curve: SMOOTH },
          { time: 0.5, poseId: 'p1', curve: SMOOTH },
        ],
        waves: [
          {
            jointId: 'chest',
            property: 'scale',
            axis: 'y',
            scale: 0.1,
            spec: countWave({ kind: 'breath', period: 1, amp: 1, inhale: 0.4 }, bump('breath')),
          },
          {
            jointId: 'head',
            property: 'rotation',
            axis: 'z',
            spec: countWave({ kind: 'simplex', period: 1, freq: 2, amp: 5, seed: 3 }, bump('sim')),
          },
          {
            jointId: 'left_wing',
            property: 'rotation',
            axis: 'z',
            spec: countWave({ kind: 'flap', period: 1, amp: 20, comLiftAmp: 0.5 }, bump('flap')),
          },
        ],
      },
    ],
  };
};

const verifyLayerPrepAndWaveIsolation = (): void => {
  const counts = { pos: 0, scl: 0, rot: 0, pPos: 0, pRot: 0, pScl: 0, breath: 0, sim: 0, flap: 0 };
  const evaluator = prepareLayerEvaluator(buildWaveClip(counts));
  const prepReads = [counts.pos, counts.scl, counts.rot, counts.pPos, counts.pRot, counts.pScl];
  assert.deepEqual(prepReads, [3, 3, 2, 3, 3, 3], 'every authored key read once during prepare');
  assert.deepEqual([counts.breath, counts.sim, counts.flap], [0, 0, 0]);

  const frames = 40;
  for (let i = 0; i < frames; i += 1) {
    const pose = evaluateLayerStack(evaluator, i / frames);
    assert.ok(pose.tail_b!.position[0] === 0 && pose.tail_b!.scale[0] === 1);
  }
  assert.deepEqual(
    [counts.pos, counts.scl, counts.rot, counts.pPos, counts.pRot, counts.pScl],
    prepReads,
    'track and pose keys must never be re-read during sampling',
  );
  assert.equal(counts.breath, frames, 'breath evaluated once per frame for chest:scale only');
  assert.equal(counts.sim, frames, 'simplex evaluated once per frame for head:rotation only');
  assert.equal(counts.flap, frames * 3, 'flap evaluated only for wing, pelvis, and root');

  let directFlap = 0;
  const directEval = prepareLayerEvaluator({
    id: 'direct_flap',
    name: 'Direct Flap',
    duration: 1,
    fps: 30,
    loop: 'loop',
    rig: { joints: [joint('pelvis', null), joint('arm', 'pelvis')] },
    layers: [
      {
        id: 'base',
        mode: 'base',
        waves: [
          {
            jointId: 'pelvis',
            property: 'position',
            axis: 'y',
            spec: countWave({ kind: 'flap', period: 1, amp: 2, comLiftAmp: 0.5 }, () => {
              directFlap += 1;
            }),
          },
        ],
      },
    ],
  });
  for (let i = 0; i < 20; i += 1) evaluateLayerStack(directEval, i / 20);
  assert.equal(directFlap, 20, 'direct pelvis:position flap evaluated once per frame');
};

// 3. Scale: dense K=2000 track across F=500 frames and sparse 32-joint 6-layer evaluation.
const verifyScale = (): void => {
  let denseReads = 0;
  const K = 2000;
  const denseKeys = Array.from({ length: K }, (_, i) => {
    const t = (K - 1 - i) / (K - 1);
    return countedKey(
      t,
      [Math.sin(t * Math.PI * 2), t * 4, Math.cos(t * Math.PI * 2)],
      () => {
        denseReads += 1;
      },
      SMOOTH,
    );
  });
  const sampleDense = prepareVec3Curve(denseKeys, [0, 0, 0], true, 1);
  assert.equal(denseReads, K);
  for (let f = 0; f < 500; f += 1) {
    assert.ok(Math.abs(sampleDense(f / 500)[1] - (f / 500) * 4) < 1e-3);
  }
  assert.equal(denseReads, K, '500-frame sampling must not re-read or re-sort dense keys');

  let activeWaves = 0;
  const joints = Array.from({ length: 32 }, (_, i) => joint(`j${i}`, i === 0 ? null : `j${i - 1}`));
  const sparseEval = prepareLayerEvaluator({
    id: 'sparse_scale',
    name: 'Sparse Scale',
    duration: 2,
    fps: 60,
    loop: 'loop',
    rig: { joints },
    layers: Array.from({ length: 6 }, (_, idx) => ({
      id: `layer_${idx}`,
      mode: idx === 0 ? ('base' as const) : ('additive' as const),
      weight: 0.5,
      tracks:
        idx < 2
          ? [
              {
                jointId: `j${idx}`,
                property: 'rotation' as const,
                keys: smoothTriplet([0, 0, 0], [30, 0, 0], [0, 0, 0], 1, 2),
              },
            ]
          : [],
      waves:
        idx === 0
          ? [
              {
                jointId: 'j1',
                property: 'position' as const,
                axis: 'y' as const,
                spec: countWave({ kind: 'breath', period: 2, amp: 1 }, () => {
                  activeWaves += 1;
                }),
              },
            ]
          : [],
    })),
  });
  for (let f = 0; f < 240; f += 1) evaluateLayerStack(sparseEval, (f / 240) * 2);
  assert.equal(activeWaves, 240, '32-joint 6-layer clip evaluates active wave once per frame');
};

// Public readonly samples cannot expose the writable tuples backing a cached channel.
const verifyBoundaryIsolation = (): void => {
  const keys = Object.freeze(
    [0, 1, 2].map((t) =>
      Object.freeze({
        id: `k${t}`,
        timeSeconds: t,
        value: Object.freeze([t + 1, 2, 3] as const),
        interpolation: 'step' as const,
      }),
    ),
  );
  for (const source of [keys, Object.freeze(keys.slice(0, 1))]) {
    const channel: TransformChannel = {
      id: 'step',
      targetNodeId: 'pelvis',
      property: 'position',
      keys: source,
    };
    const baked: BakedChannel = {
      jointId: 'pelvis',
      property: 'position',
      keys: Object.freeze(
        source.map((k) =>
          Object.freeze({
            time: k.timeSeconds,
            value: k.value,
            interpolation: k.interpolation,
          }),
        ),
      ),
    };
    for (const t of [-1, 0.5, 1.5, 3]) {
      const raw = sampleNumericTransformChannel(channel, t)!;
      const expected = [...raw];
      Reflect.set(raw, '0', 999);
      assert.deepEqual(sampleNumericTransformChannel(channel, t), expected);
      assert.deepEqual(
        sampleComposedNumericTransformChannel(channel, t, { restValue: [1, 0, 0] }),
        [expected[0]! + 1, expected[1], expected[2]],
      );
      const preparedBaked = prepareBakedChannels([baked]);
      const bakedValue = preparedBaked.sampleVec3(baked, t, [0, 0, 0]);
      Reflect.set(bakedValue, '0', 999);
      assert.deepEqual(preparedBaked.sampleVec3(baked, t, [0, 0, 0]), expected);
    }
  }
};

const verifyUnfrozenAuditPrep = (clip: BakedClip, joints: readonly RigJoint[]): void => {
  const death = {
    ...clip,
    id: 'death',
    name: 'death',
    purpose: 'collapse' as const,
    loop: 'once',
    loopMode: 'hold_on_last_frame',
  } as const;
  const preparations: number[] = [];
  const mutableClips = [clip, death].map((source) => ({
    ...source,
    channels: source.channels.map((ch) => {
      const i = preparations.push(0) - 1;
      return {
        ...ch,
        keys: new Proxy(
          ch.keys.map((k) => ({ ...k, value: [...k.value] })),
          {
            get(target, prop, receiver) {
              if (prop === 'map') {
                return (...args: Parameters<typeof target.map>) => {
                  const mapped = target.map(...args);
                  // Preparation materializes key records; pelvis-pop metrics map scalar heights.
                  if (mapped.length > 0 && typeof mapped[0] === 'object') preparations[i]! += 1;
                  return mapped;
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          },
        ) as BakedChannel['keys'],
      };
    }),
  }));
  assert.ok(mutableClips.every((c) => c.channels.every((ch) => !Object.isFrozen(ch.keys))));
  const skinBounds = [{ boneId: 'pelvis', localPoints: [[0, -2, 0] as Vec3] }];
  const expected = evaluateMotionQuality({ clips: [clip, death], joints, skinBounds });
  const actual = evaluateMotionQuality({
    clips: mutableClips,
    joints,
    skinBounds,
  });
  assert.ok(actual.deductions.some((d) => d.startsWith('death_ground_contact')));
  assert.deepEqual(actual, expected);
  assert.deepEqual(
    preparations,
    preparations.map(() => 1),
    'all audit metrics and repeated world-pose queries share one preparation per channel',
  );
};

const verifyAuditPrep = (): void => {
  const counts = { pos: 0, scl: 0, rot: 0, pPos: 0, pRot: 0, pScl: 0, breath: 0, sim: 0, flap: 0 };
  const spec = buildWaveClip(counts);
  verifyUnfrozenAuditPrep(bakeClip(spec), spec.rig.joints);
};

verifyPreparedCurves();
verifyBoundaryIsolation();
verifyAuditPrep();
verifyLayerPrepAndWaveIsolation();
verifyScale();
