import assert from 'node:assert/strict';
import { prepareVec3Curve } from '../../src/animation/curves';
import type { CurveSpec, TransformKeyframe } from '../../src/animation/contract';
import type { Vec3 } from '../../src/model/identity';
import { channelOf, compileCreature, onlyClip } from './authorfixture';

const h = 1e-6;
const values = [0, 1, 0, -1, 0];
const makeKeys = (times: readonly number[], base: number, kind: CurveSpec['kind'] = 'smooth') =>
  times.map((time, i): TransformKeyframe => ({
    time,
    value: [base + values[i]!, base + 0.5 * values[i]!, base - 0.25 * values[i]!],
    curve: { kind },
  }));
const gaps = [
  [0, 0.2, 0.4, 0.6, 0.8],
  [0.2, 0.4, 0.6, 0.8, 1],
  [0.1, 0.3, 0.5, 0.7, 0.9],
];

for (const base of [0, 2]) {
  const fallback: Vec3 = [base, base, base];
  for (const times of gaps) {
    const keys = makeKeys(times, base);
    const original = JSON.stringify(keys);
    const sample = prepareVec3Curve([...keys].reverse(), fallback, true, 1);
    for (const time of [0, times[0]!, times[4]!, 1, 2]) {
      for (const side of [-h, h]) {
        const at = sample(time);
        const nearby = sample(time + side);
        for (let axis = 0; axis < 3; axis++) {
          const velocity = (nearby[axis]! - at[axis]!) / side;
          assert.ok(
            Math.abs(velocity) < 1e-4,
            `base ${base}, times ${times}, t=${time}: ${velocity}`,
          );
        }
      }
    }
    for (const key of keys) assert.deepEqual(sample(key.time), key.value);
    for (const time of [times[0]! / 2, (times[4]! + 1) / 2]) {
      assert.deepEqual(sample(time), fallback, 'edge hold must stay exact');
    }
    for (let i = 0; i < 4; i++) {
      const a = keys[i]!;
      const b = keys[i + 1]!;
      let previous = sample(a.time);
      for (let step = 1; step <= 100; step++) {
        const current = sample(a.time + ((b.time - a.time) * step) / 100);
        for (let axis = 0; axis < 3; axis++) {
          const direction = Math.sign(b.value[axis]! - a.value[axis]!);
          assert.ok(direction * (current[axis]! - previous[axis]!) >= -1e-12);
          assert.ok(current[axis]! >= Math.min(a.value[axis]!, b.value[axis]!) - 1e-12);
          assert.ok(current[axis]! <= Math.max(a.value[axis]!, b.value[axis]!) + 1e-12);
        }
        previous = current;
      }
    }
    assert.equal(JSON.stringify(keys), original, 'preparation must not mutate authored keys');
  }

  // Full-span uneven intervals retain the original arithmetic mean seam tangent.
  const full = prepareVec3Curve(makeKeys([0, 0.1, 0.4, 0.7, 1], base), fallback, true, 1);
  const expected = 0.5 * (1 / 0.1 + 1 / 0.3);
  for (const side of [-h, h]) {
    assert.ok(Math.abs((full(side)[0] - base) / side - expected) < 5e-4);
  }
  const times = gaps[0]!;
  const once = prepareVec3Curve(makeKeys(times, base), fallback, false, 1);
  assert.ok(Math.abs((once(h)[0] - base) / h - 5) < 1e-4);
  for (const kind of ['step', 'linear'] as const) {
    const sample = prepareVec3Curve(makeKeys(times, base, kind), fallback, true, 1);
    assert.equal(sample(0.1)[0], base + (kind === 'step' ? 0 : 0.5));
    assert.deepEqual(sample(0.9), fallback);
  }
}

// Native source must carry the zero-velocity endpoint shape into baked channels.
for (const property of ['position', 'scale'] as const) {
  const base = property === 'scale' ? 2 : 0;
  const unit = property === 'position' ? 'u' : '';
  const keys = makeKeys(gaps[0]!, base);
  const compiled = compileCreature(
    `
    motion held for Rig {
      duration = 1s; fps = 120; loop = loop;
      track root.${property} {
        ${keys.map((k) => `key ${k.time}s = (${k.value.map((v) => `${v}${unit}`).join(', ')}) smooth;`).join('\n')}
      }
    }
  `,
    ['held'],
  );
  assert.ok(compiled.ok, JSON.stringify(compiled));
  const channel = channelOf(onlyClip(compiled.document), 'root', property);
  assert.ok(channel);
  // Smoothstep with zero endpoint tangents: 3u² - 2u³ at the first baked frame.
  const u = 1 / 120 / 0.2;
  const delta = 3 * u * u - 2 * u * u * u;
  for (const [time, expected] of [
    [1 / 120, base + delta],
    [0.8 - 1 / 120, base - delta],
  ]) {
    const key = channel.keys.find((k) => Math.abs(k.timeSeconds - time!) < 1e-6);
    assert.ok(key, `missing baked frame at ${time}`);
    assert.ok(typeof key.value[0] === 'number');
    assert.ok(
      Math.abs(key.value[0] - expected!) < 2e-6,
      `${property}: ${key.value[0]} vs ${expected}`,
    );
  }
  for (const key of channel.keys.filter((k) => k.timeSeconds >= 0.8)) {
    assert.deepEqual(key.value, [base, base, base]);
  }
}
