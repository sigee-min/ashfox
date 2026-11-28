import assert from 'node:assert/strict';
import { GrowableFloat32, GrowableFloat64, GrowableUint32 } from '../../src/math/typedBuffer';

const testGrowableFloat32 = (): void => {
  const buf = new GrowableFloat32(4);
  assert.equal(buf.length, 0);
  assert.equal(buf.capacity, 4);

  buf.push(1.5);
  buf.push2(2.25, -3.5);
  buf.push3(4, 5, 6);
  assert.equal(buf.length, 6);
  assert.equal(buf.capacity, 8);

  const view = buf.subarray();
  assert.ok(view instanceof Float32Array);
  assert.equal(view.length, 6);
  assert.equal(view.buffer, buf.subarray().buffer);
  assert.deepEqual(Array.from(view), [1.5, 2.25, -3.5, 4, 5, 6]);

  buf.pushArray([7, 8, 9, 10]);
  assert.equal(buf.length, 10);
  assert.equal(buf.capacity, 16);
  assert.equal(buf.at(9), 10);

  buf.set(1, -1.25);
  assert.equal(buf.at(1), -1.25);

  buf.truncate(3);
  assert.equal(buf.length, 3);
  assert.deepEqual(buf.toArray(), [1.5, -1.25, -3.5]);

  buf.clear();
  assert.equal(buf.length, 0);
  assert.equal(buf.subarray().length, 0);
};

const testGrowableFloat64 = (): void => {
  const buf = new GrowableFloat64(2);
  const precise = 0.05770654702647439;
  buf.push3(precise, -precise, Math.SQRT1_2);
  assert.equal(buf.capacity, 4);
  const view = buf.subarray();
  assert.ok(view instanceof Float64Array);
  assert.equal(view[0], precise);
  assert.equal(view[2], Math.SQRT1_2);
  buf.pushArray(new Float64Array([1e-12, 1e12]));
  assert.equal(buf.length, 5);
  assert.equal(buf.capacity, 8);
  assert.equal(buf.at(3), 1e-12);
};

const testGrowableUint32 = (): void => {
  const buf = new GrowableUint32(4);
  buf.push(10);
  buf.push3(20, 30, 40);
  buf.pushQuadIndices(0, false);
  assert.equal(buf.length, 10);
  assert.equal(buf.capacity, 16);
  assert.deepEqual(buf.toArray().slice(4), [0, 1, 2, 0, 2, 3]);

  buf.pushQuadIndices(100, true);
  assert.deepEqual(buf.toArray().slice(10), [101, 102, 103, 101, 103, 100]);

  buf.pushOffset([0, 1, 2], 500);
  assert.deepEqual(buf.toArray().slice(16), [500, 501, 502]);

  const view = buf.subarray();
  assert.ok(view instanceof Uint32Array);
  assert.equal(view.length, 19);
  buf.push(4294967295);
  assert.equal(buf.at(19), 4294967295);
};

testGrowableFloat32();
testGrowableFloat64();
testGrowableUint32();
