import assert from 'node:assert/strict';
import { ProjectExportError } from '../../src/export/contract';
import { snapshotExportData } from '../../src/export/pipeline/dataSnapshot';

const snapshot = (keys: number[]) =>
  snapshotExportData({ animation: { keys } }, 'document', 'Invalid export').animation.keys;

for (const size of [0, 1, 8192]) {
  const keys = Array.from({ length: size }, (_, index) => index);
  const reads: PropertyKey[] = [];
  const copy = snapshot(
    new Proxy(keys, {
      getOwnPropertyDescriptor(target, key) {
        if (key !== 'length') reads.push(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    }),
  );
  assert.equal(reads.length, size);
  assert.deepEqual(reads, Object.keys(keys));
  assert.deepEqual(copy, keys);
  assert.notEqual(copy, keys);
  assert.ok(Object.isFrozen(copy));
}

const rejects = (keys: number[], path = 'document.animation.keys') => {
  assert.throws(
    () => snapshot(keys),
    (error: unknown) => {
      assert.ok(error instanceof ProjectExportError);
      assert.equal(error.findings[0].code, 'format.unsupported_data');
      assert.equal(error.findings[0].path, path);
      return true;
    },
  );
};

rejects(new Array<number>(1));
rejects(Object.assign([1], { extra: 2 }));
rejects(Object.defineProperty([1], Symbol('extra'), { value: 2 }));
rejects(Object.setPrototypeOf([1], null));
rejects(Object.defineProperty([1, 2], '1', { enumerable: false }), 'document.animation.keys.1');
rejects(
  Object.defineProperty([1, 2], '0', {
    get: () => assert.fail('Snapshot must never invoke getters'),
  }),
  'document.animation.keys.0',
);

// A proxy can report a complete key list even when an index is missing.
rejects(
  new Proxy([1, 2], {
    getOwnPropertyDescriptor(target, key) {
      return key === '1' ? undefined : Reflect.getOwnPropertyDescriptor(target, key);
    },
  }),
  'document.animation.keys.1',
);
