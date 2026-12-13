import assert from 'node:assert/strict';
import {
  buildExpressionVariantPlanes,
  compileExpressionChannels,
} from '../../../src/model/expression';
import { compileWorkspace, rig, root } from './parserfixture';

const rotation = (degrees: number) => `(${degrees}deg, 0deg, 0deg)`;
const track = (degrees: number) =>
  `track chest.rotation { key 0s = ${rotation(degrees)} linear; key 1s = ${rotation(degrees)} step; }`;
const entry = (degrees: number) => `chest.rotation = ${rotation(degrees)};`;
const sourceWith = (body: string) =>
  rig.replace('    track chest.rotation', `${body}\n    track chest.rotation`);

const valid = compileWorkspace(root, {
  rig: sourceWith(`
    layer first : override { ${track(1)} }
    layer second : additive { ${track(2)} }
    pose start { ${entry(1)} root.rotation = ${rotation(3)}; root.scale = (1, 1, 1); }
    pose end { ${entry(2)} }
  `),
});
assert.ok(valid.ok, valid.ok ? '' : valid.diagnostics.map((d) => d.message).join('\n'));

for (const [body, duplicate] of [
  [`layer first : override { ${track(1)} ${track(2)} }`, track(2)],
  [`pose start { ${entry(1)} root.rotation = ${rotation(3)}; ${entry(2)} }`, entry(2)],
  [track(1), 'track chest.rotation {\n'],
]) {
  const source = sourceWith(body);
  const result = compileWorkspace(root, { rig: source });
  assert.ok(!result.ok, body);
  assert.deepEqual(
    result.diagnostics.map(({ code, path, span }) => [code, path, span.start.offset]),
    [['asset.duplicate-motion-track', 'dragon/rig.ashfox', source.indexOf(duplicate)]],
  );
}

const scalePose = (value: string) => `pose prismBloom { root.scale = ${value}; }`;
const scaleTrack = (value: string) =>
  `track root.scale { key 0s = ${value} linear; key 1s = (1, 1, 1) step; }`;

for (const value of ['(1, 0, 1)', '(1, -1, 1)', '(0, 2, 1)', '(1, 2, -0.5)']) {
  for (const channel of [scalePose, scaleTrack]) {
    const source = sourceWith(channel(value));
    const result = compileWorkspace(root, { rig: source });
    assert.ok(!result.ok, channel(value));
    // Tuple spans run from the first component through the closing parenthesis.
    const start = source.indexOf(value);
    assert.deepEqual(
      result.diagnostics.map(({ code, path, span }) => [
        code,
        path,
        span.start.offset,
        span.end.offset,
      ]),
      [['asset.invalid-motion-scale', 'dragon/rig.ashfox', start + 1, start + value.length]],
    );
  }
}

const ratio = '(0.125, 1, 2)';
const scaled = compileWorkspace(root, {
  rig: sourceWith(`${scalePose(ratio)} ${scaleTrack(ratio)}`),
});
assert.ok(scaled.ok, scaled.ok ? '' : scaled.diagnostics.map((d) => d.message).join('\n'));
const [motion] = Object.values(scaled.hir.motions);
const poseScale = motion.poses.find((pose) => pose.id === 'prismBloom')?.entries[0].value;
assert.equal(poseScale?.type, 'vec3<ratio>');
assert.deepEqual(
  poseScale,
  motion.tracks.find((track) => track.property === 'scale')?.keyframes[0].value,
);

const planes = buildExpressionVariantPlanes(
  {
    slotId: 'prism',
    parentId: null,
    origin: [0, 0, 0],
    size: [1, 1],
    uAxis: [1, 0, 0],
    vAxis: [0, 1, 0],
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    pivot: [0, 0, 0],
    visible: true,
  },
  ['clear', 'glowing'].map((variant) => ({
    variant,
    textureId: variant,
    coverageId: variant,
    uv: [0, 0, 1, 1] as const,
  })),
);
const visibility = compileExpressionChannels(
  [{ slot: 'prism', entries: [{ startTime: 0.5, endTime: null, variant: 'glowing' }], paired: [] }],
  Object.fromEntries(planes.map((plane) => [plane.id, plane])),
);
assert.deepEqual(
  Object.values(visibility).map((channel) => channel.keys.map((key) => key.value)),
  [
    [
      [1, 1, 1],
      [0, 0, 0],
    ],
    [
      [0, 0, 0],
      [1, 1, 1],
    ],
  ],
);
