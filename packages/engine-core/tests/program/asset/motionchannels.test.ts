import assert from 'node:assert/strict';
import {
  buildExpressionVariantPlanes,
  compileExpressionChannels,
  indexExpressionSlots,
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

const makePlanes = (slotId: string, placement: 'front' | 'lateral_pair' = 'front') =>
  buildExpressionVariantPlanes(
    {
      slotId,
      placement,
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
const planes = makePlanes('prism');
const visibility = compileExpressionChannels(
  [{ slot: 'prism', entries: [{ startTime: 0.5, endTime: null, variant: 'glowing' }], paired: [] }],
  indexExpressionSlots(planes),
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

const matchingWork = (size: number) => {
  const ids = Array.from({ length: size }, (_, i) => 'rig/' + i + '/prism');
  const index = indexExpressionSlots(ids.flatMap((id) => makePlanes(id)));
  const entries = [{ startTime: 0, endTime: null, variant: 'clear' }];
  const specs = ids.map((slot) => ({ slot, entries, paired: entries }));
  let visits = 0;
  const slots = {
    get(name: string) {
      const matches = index.get(name);
      visits += 1 + (matches?.length ?? 0);
      return matches;
    },
  };
  for (const clip of ['one', 'two']) {
    const channels = compileExpressionChannels(specs, slots, 1, clip);
    assert.equal(Object.keys(channels).length, 2 * size);
  }
  assert.deepEqual(
    index.get('prism')?.map((slot) => slot.id),
    ids,
  );
  assert.deepEqual(index.get('1/prism'), index.get('rig/1/prism'));
  assert.equal(index.get('missing'), undefined);
  return visits;
};
assert.deepEqual([32, 64].map(matchingWork), [128, 256]);

const timelineSorts = (size: number, differentRest: boolean, stagger: boolean) => {
  const nodes = Array.from({ length: size }, (_, i) =>
    makePlanes('rig/' + i + '/prism', 'lateral_pair'),
  ).flatMap((pair, i) =>
    differentRest && i === 0
      ? pair.map((plane, j) => ({
          ...plane,
          transform: { ...plane.transform, scale: pair[(j + 2) % 4]!.transform.scale },
        }))
      : pair,
  );
  const entries = [
    { startTime: 0.5, endTime: 0.75, variant: 'clear' },
    { startTime: 0.5, endTime: 0.75, variant: 'glowing' },
  ];
  const paired = stagger ? entries.map((e) => ({ ...e, startTime: 0.625, endTime: 1 })) : entries;
  const slots = indexExpressionSlots(nodes);
  let sorts = 0;
  const original = Array.prototype.sort;
  Array.prototype.sort = function <T>(this: T[], compare?: (a: T, b: T) => number) {
    sorts++;
    return original.call(this, compare);
  };
  try {
    const channels = compileExpressionChannels([{ slot: 'prism', entries, paired }], slots, 1);
    assert.equal(Object.keys(channels).length, size * 4);
    const [first, second] = Object.values(channels);
    assert.notEqual(first!.targetNodeId, second!.targetNodeId);
    assert.deepEqual(
      first!.keys.map((k) => k.timeSeconds),
      differentRest ? [0, 1] : [0, 0.5, 0.75, 1],
    );
    assert.deepEqual(
      second!.keys.map((k) => k.timeSeconds),
      differentRest ? [0, 1] : stagger ? [0, 0.625, 1] : [0, 0.5, 0.75, 1],
    );
  } finally {
    Array.prototype.sort = original;
  }
  return sorts;
};
for (const size of [16, 32]) {
  assert.equal(timelineSorts(size, false, false), 1);
  assert.equal(timelineSorts(size, true, false), 2);
  assert.equal(timelineSorts(size, false, true), 2);
}
