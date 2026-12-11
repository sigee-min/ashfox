import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { disposeGlbTree, parseGlbBytes } from '../../../render-core/src/glbLoad';
import { isThreeMesh, isThreeStandardMaterial } from '../../../render-core/src/threeGuards';

const texturedGlb = (withImageUri = true): Uint8Array =>
  encodeGlbContainer(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [0, 0, 0] }],
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      textures: [{ source: 0 }],
      images: [
        withImageUri
          ? {
              uri: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=',
            }
          : {},
      ],
    },
    new Uint8Array(),
  );

const run = async (): Promise<void> => {
  const selfBefore = Object.getOwnPropertyDescriptor(globalThis, 'self');
  const pending = [parseGlbBytes(texturedGlb()), parseGlbBytes(texturedGlb())];
  const selfDuring = Object.getOwnPropertyDescriptor(globalThis, 'self');
  const loaded = await Promise.all(pending);
  assert.deepEqual(selfDuring, selfBefore, 'starting a headless parse must not install self');
  for (const { scene } of loaded) {
    const mesh = scene.children[0];
    assert.ok(mesh && isThreeMesh(mesh));
    assert.ok(!Array.isArray(mesh.material) && isThreeStandardMaterial(mesh.material));
    assert.ok(mesh.material.map?.isTexture, 'headless texture URL lookup still succeeds');
    assert.equal(mesh.material.map.flipY, false);
    disposeGlbTree(scene);
  }
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(globalThis, 'self'),
    selfBefore,
    'headless parsing must not leave a browser animation context for WebGLRenderer',
  );
  await assert.rejects(parseGlbBytes(texturedGlb(false)), /missing URI and bufferView/);
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'self'), selfBefore);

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
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'self'), selfBefore);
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
