import assert from 'node:assert/strict';

import type { TransformChannel, TransformKeyframe } from '../../src/model';
import { compileMinecraftAnimationChannel } from '../../src/export/minecraft/channel';
import { optimizeMinecraftAnimationChannel } from '../../src/export/minecraft/optimize';

const channel = (
  property: TransformChannel['property'],
  count: number,
  valueAt: (index: number) => TransformKeyframe['value'],
): TransformChannel => ({
  id: 'test-channel' as TransformChannel['id'],
  targetNodeId: 'test-bone' as TransformChannel['targetNodeId'],
  property,
  keys: Array.from({ length: count }, (_, index) => ({
    id: `key-${index}` as TransformKeyframe['id'],
    timeSeconds: index,
    value: valueAt(index),
    interpolation: 'linear',
  })),
});

// Opposite endpoints make the alternating channel repeatedly split near an
// edge. Count comparison work without relying on timing or a production hook.
for (const count of [2048, 8192]) {
  const input = channel('position', count, (index) => [index % 2 ? -2 : 2, 3, 4]);
  let timeReads = 0;
  const measured = {
    ...input,
    keys: input.keys.map((key) => ({
      ...key,
      get timeSeconds() {
        timeReads += 1;
        assert.ok(timeReads <= 3 * 16 * count, 'linear key comparison budget exceeded');
        return key.timeSeconds;
      },
    })),
  };
  const optimized = optimizeMinecraftAnimationChannel(measured);
  assert.ok(timeReads > 3 * count, 'fixture must exercise repeated segment scans');
  assert.equal(optimized.keys.length, count);
  assert.ok(optimized.keys.every((key, index) => key === measured.keys[index]));

  for (const dialect of ['bedrock', 'geckolib5'] as const) {
    const options = { dialect, formatVersion: '1.8.0' } as const;
    const encoded = JSON.stringify(compileMinecraftAnimationChannel(input, options));
    assert.equal(encoded, JSON.stringify(compileMinecraftAnimationChannel(input, options)));
    assert.deepEqual(
      Object.entries(JSON.parse(encoded)),
      input.keys.map((key) => [String(key.timeSeconds), [-(key.value[0] as number), 3, 4]]),
    );
  }
}

// A piecewise-linear channel still reduces fully, including at a split that
// must survive. The two segments have different slopes and vector components.
const ramp = channel('scale', 8193, (index) => [
  1 + index / 4096,
  1 + Math.abs(index - 4096) / 4096,
  2 - index / 8192,
]);
const rampKeys = [ramp.keys[0], ramp.keys[4096], ramp.keys[8192]];
assert.deepEqual(optimizeMinecraftAnimationChannel(ramp).keys, rampKeys);

for (const [property, tolerance] of [
  ['position', 0.000001],
  ['scale', 0.000001],
  ['rotation', 0.0005],
] as const) {
  for (const magnitude of [tolerance, tolerance * 1.01]) {
    const input = channel(property, 3, (index) => [index, index === 1 ? magnitude : 0, 1]);
    const expected = magnitude > tolerance ? input.keys : [input.keys[0], input.keys[2]];
    assert.deepEqual(optimizeMinecraftAnimationChannel(input).keys, expected);
  }
}
