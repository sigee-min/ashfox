import assert from 'node:assert/strict';
import { compare, high, low, withIdentity } from './support/worldidentity';

withIdentity((fixture) => {
  const snapshot = fixture(true);
  const a = compare(snapshot, low);
  const b = compare(snapshot, high);
  assert.equal(a.dressing, 'low');
  assert.equal(b.dressing, 'high');
  assert.ok(b.count! > a.count!);
  assert.equal(a.sourceHash, b.sourceHash);
  assert.notEqual(a.buildKey, b.buildKey);
  assert.deepEqual(compare(snapshot, low), a);
  assert.deepEqual(
    compare(snapshot, { world: { aoStrength: 0.3, ...high.world } }),
    compare(snapshot, { world: { ...high.world, aoStrength: 0.3 } }),
  );
});
