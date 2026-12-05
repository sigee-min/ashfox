import assert from 'node:assert/strict';

import {
  analyzeAnimationPreview,
  animationPreviewIssues,
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
  sampleNumericTransformChannel,
  type AnimationClip,
  type TransformChannel,
} from '../../src';

const assertVectorClose = (
  actual: readonly number[] | null,
  expected: readonly number[],
  message: string,
): void => {
  assert.ok(actual, message);
  expected.forEach((value, index) => {
    assert.ok(
      Math.abs((actual?.[index] ?? Number.NaN) - value) < 0.000001,
      `${message}: component ${index}`,
    );
  });
};

const channel = (interpolation: 'linear' | 'step' | 'catmullrom'): TransformChannel => ({
  id: `channel-${interpolation}`,
  targetNodeId: 'bone-body',
  property: 'rotation',
  keys: [
    {
      id: 'start',
      timeSeconds: 0,
      value: [0, 0, 0],
      interpolation,
    },
    {
      id: 'middle',
      timeSeconds: 1,
      value: [1, 0, 0],
      interpolation,
    },
    {
      id: 'end',
      timeSeconds: 2,
      value: [0, 0, 0],
      interpolation,
    },
  ],
});

assert.deepEqual(sampleNumericTransformChannel(channel('linear'), 0.5), [0.5, 0, 0]);
assert.deepEqual(sampleNumericTransformChannel(channel('step'), 0.5), [0, 0, 0]);
assert.deepEqual(
  sampleNumericTransformChannel(channel('catmullrom'), 0.5),
  [0.5625, 0, 0],
  'viewport and baked glTF must share one Catmull-Rom evaluator',
);

const delayed: TransformChannel = {
  ...channel('linear'),
  keys: [
    {
      id: 'delayed',
      timeSeconds: 1,
      value: [10, 0, 0],
      interpolation: 'linear',
    },
  ],
};
assert.deepEqual(
  sampleNumericTransformChannel(delayed, 0.5),
  [10, 0, 0],
  'every target holds the first key before its time (#R2-7)',
);

const unsupported: TransformChannel = {
  ...channel('linear'),
  rotationSpace: 'entity',
  keys: [
    {
      id: 'expression',
      timeSeconds: 0,
      value: [{ kind: 'molang', source: 'query.life_time' }, 0, 0],
      interpolation: 'linear',
      preValue: [0, 0, 0],
      easing: { type: 'easeInQuad' },
    },
  ],
};
assert.deepEqual(
  animationPreviewIssues(unsupported).map((issue) => issue.code),
  ['entity_rotation', 'molang', 'easing', 'split_value'],
);
assert.equal(sampleNumericTransformChannel(unsupported, 0), null);

const constantChannel = (
  id: string,
  property: TransformChannel['property'],
  value: readonly [number, number, number],
): TransformChannel => ({
  id,
  targetNodeId: 'bone-body',
  property,
  keys: [
    {
      id: `${id}-key`,
      timeSeconds: 0,
      value,
      interpolation: 'linear',
    },
  ],
});

assert.deepEqual(
  sampleComposedNumericTransformChannel(constantChannel('position', 'position', [1, 2, 3]), 0, {
    restValue: [4, 8, 12],
    translationScale: 0.5,
  }),
  [4.5, 9, 13.5],
  'translation must add a unit-scaled animation delta to the rest pose',
);
assert.deepEqual(
  sampleComposedNumericTransformChannel(constantChannel('scale', 'scale', [1.5, 0.5, 2]), 0, {
    restValue: [2, 3, 4],
  }),
  [3, 1.5, 8],
  'scale animation must multiply the non-identity rest scale',
);
assertVectorClose(
  sampleComposedNumericTransformChannel(constantChannel('rotation', 'rotation', [4, 5, 6]), 0, {
    restValue: [10, 20, 30],
  }),
  [11.061422211817163, 26.325230793564007, 35.7565656181796],
  'rotation must compose rest and animation quaternions before Euler XYZ output',
);

const unsupportedClip: AnimationClip = {
  id: 'clip-unsupported-preview',
  name: 'Idle',
  durationSeconds: 1,
  fps: 20,
  loop: 'loop',
  startDelay: { kind: 'molang', source: '0.1' },
  loopDelay: { kind: 'molang', source: '0.2' },
  animationTimeUpdate: {
    kind: 'molang',
    source: 'query.anim_time',
  },
  blendWeight: 0.5,
  overridePreviousAnimation: true,
  channels: { [unsupported.id]: unsupported },
  triggers: {
    'trigger-particle': {
      id: 'trigger-particle',
      type: 'particle',
      keys: [
        {
          id: 'particle-key',
          timeSeconds: 0.25,
          value: { effect: 'ashfox:test' },
        },
      ],
    },
    'trigger-sound': {
      id: 'trigger-sound',
      type: 'sound',
      keys: [
        {
          id: 'sound-key',
          timeSeconds: 0.25,
          value: { effect: 'ashfox:test' },
        },
      ],
    },
    'trigger-timeline': {
      id: 'trigger-timeline',
      type: 'timeline',
      keys: [
        {
          id: 'timeline-key',
          timeSeconds: 0.25,
          value: 'variable.test = 1;',
        },
      ],
    },
  },
};
assert.deepEqual(
  analyzeAnimationPreview(unsupportedClip).map((issue) => issue.code),
  [
    'entity_rotation',
    'molang',
    'easing',
    'split_value',
    'start_delay',
    'loop_delay',
    'animation_time_update',
    'blend_weight',
    'override_previous_animation',
    'particle_trigger',
    'sound_trigger',
    'timeline_trigger',
  ],
  'the clip analyzer must disclose every semantic omitted by live preview',
);

// Native quaternion rotation sampling must produce unit quaternions via SLERP/Hermite across gimbal pitches.
const gimbalChannel: TransformChannel = {
  id: 'gimbal-slerp',
  targetNodeId: 'bone-arm',
  property: 'rotation',
  keys: [
    { id: 'k0', timeSeconds: 0, value: [90, 0, 0], interpolation: 'linear' },
    { id: 'k1', timeSeconds: 1, value: [90, 90, 0], interpolation: 'linear' },
  ],
};
const qMid = sampleComposedQuaternionChannel(gimbalChannel, 0.5, [10, 20, 30]);
assert.ok(qMid, 'expected native quaternion sample');
assert.ok(Math.abs(Math.hypot(...qMid) - 1) < 1e-6, 'sampled quaternion must be unit length');
const hermiteChannel: TransformChannel = {
  ...gimbalChannel,
  keys: [
    { id: 's0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'catmullrom' },
    { id: 's1', timeSeconds: 0.5, value: [45, 30, 15], interpolation: 'catmullrom' },
    { id: 's2', timeSeconds: 1.0, value: [90, 0, 0], interpolation: 'catmullrom' },
  ],
};
const qHermite = sampleComposedQuaternionChannel(hermiteChannel, 0.25, [0, 0, 0]);
assert.ok(
  qHermite && Math.abs(Math.hypot(...qHermite) - 1) < 1e-6,
  'Hermite quaternion must be unit length',
);

// sampleComposedNumericTransformChannel must sample catmullrom rotation cleanly via SO(3) without flips.
const sprintArmChannel: TransformChannel = {
  id: 'sprint-arm',
  targetNodeId: 'left_arm',
  property: 'rotation',
  keys: [
    { id: 'a0', timeSeconds: 0, value: [-48, 0, -16], interpolation: 'catmullrom' },
    { id: 'a1', timeSeconds: 0.28, value: [48, 0, -16], interpolation: 'catmullrom' },
    { id: 'a2', timeSeconds: 0.56, value: [-48, 0, -16], interpolation: 'catmullrom' },
  ],
};
let prevArmEuler = sampleComposedNumericTransformChannel(sprintArmChannel, 0, {
  restValue: [0, 0, 0],
});
assert.ok(prevArmEuler, 'expected composed numeric arm rotation');
for (let i = 1; i <= 68; i += 1) {
  const t = (i / 68) * 0.56;
  const euler = sampleComposedNumericTransformChannel(sprintArmChannel, t, {
    restValue: [0, 0, 0],
  });
  assert.ok(euler, `expected arm sample at t=${t}`);
  const maxAxisJump = Math.max(
    Math.abs(euler[0] - prevArmEuler![0]),
    Math.abs(euler[1] - prevArmEuler![1]),
    Math.abs(euler[2] - prevArmEuler![2]),
  );
  assert.ok(maxAxisJump <= 10, `unexpected Euler jump at step ${i}: ${maxAxisJump} deg`);
  prevArmEuler = euler;
}
