import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { parseGlbBytes } from '../../../render-core/src/glbLoad';

const run = async (): Promise<void> => {
  const failure = new Error('parser rejected test bytes');
  const parse = mock.method(GLTFLoader.prototype, 'parseAsync', () => Promise.reject(failure));
  const parseInput = async (bytes: Uint8Array): Promise<ArrayBuffer> => {
    await assert.rejects(parseGlbBytes(bytes), (error) => error === failure);
    const data = parse.mock.calls.at(-1)?.arguments[0];
    assert.ok(data instanceof ArrayBuffer);
    return data;
  };

  try {
    const full = new Uint8Array([1, 2, 3]);
    assert.strictEqual(await parseInput(full), full.buffer, 'reuse the full backing buffer');

    const padded = new Uint8Array([98, 1, 2, 3, 99]);
    assert.deepEqual(new Uint8Array(await parseInput(padded.subarray(1, 4))), full);
    assert.deepEqual(
      new Uint8Array(await parseInput(padded.subarray(0, 2))),
      padded.subarray(0, 2),
    );

    const shared = new Uint8Array(new SharedArrayBuffer(full.byteLength));
    shared.set(full);
    assert.deepEqual(new Uint8Array(await parseInput(shared)), full);
    assert.equal(
      (globalThis as { self?: unknown }).self,
      undefined,
      'parseGlbBytes must not leak globalThis.self after settling in Node',
    );
  } finally {
    parse.mock.restore();
  }
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
