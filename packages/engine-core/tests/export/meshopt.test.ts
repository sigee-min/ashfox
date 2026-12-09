import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { align4 } from '@ashfox/internal-contracts';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import type { CompiledGltf } from '../../src/export/targets/gltf/build';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { buildGlb, parseGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { encodeMeshoptBufferViews } from '../../src/export/targets/gltf/mesh/meshoptEncode';

const validator = require('gltf-validator') as {
  validateBytes: (bytes: Uint8Array) => Promise<{
    issues: { numErrors: number; numWarnings: number; messages: unknown[] };
  }>;
};

const vertexCount = 60_000;
const vertexStride = 12;
const rawSize = 256 * 1024;

const makeFixture = (pool: boolean): CompiledGltf => {
  const rawStart = 4;
  const positionStart = align4(rawStart + rawSize + 1);
  const tailStart = positionStart + vertexCount * vertexStride;
  const normalStart = align4(tailStart + rawSize + 3);
  const byteLength = normalStart + vertexCount * vertexStride;
  const binary = new Uint8Array(byteLength + 8).subarray(8);
  const floats = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  binary.fill(0x31, rawStart, rawStart + rawSize + 1);
  binary.fill(0x42, tailStart, tailStart + rawSize + 3);
  for (let i = 0; i < vertexCount; i++) {
    floats.setFloat32(positionStart + i * vertexStride, i % 3 === 1 ? 1 : 0, true);
    floats.setFloat32(positionStart + i * vertexStride + 4, i % 3 === 2 ? 1 : 0, true);
    floats.setFloat32(normalStart + i * vertexStride + 8, 1, true);
  }
  return {
    binary,
    document: {
      asset: { version: '2.0', generator: 'meshopt assembly regression' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, mode: 4 }] }],
      buffers: [{ byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: rawStart, byteLength: rawSize + 1 },
        {
          buffer: 0,
          byteOffset: positionStart,
          byteLength: vertexCount * vertexStride,
          target: 34962,
        },
        {
          buffer: 0,
          byteOffset: tailStart,
          byteLength: rawSize + 3,
          ...(!pool && { target: 34962 }),
        },
        {
          buffer: 0,
          byteOffset: normalStart,
          byteLength: vertexCount * vertexStride,
          target: 34962,
        },
      ],
      accessors: [
        {
          bufferView: 1,
          componentType: 5126,
          count: vertexCount,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
        { bufferView: 3, componentType: 5126, count: vertexCount, type: 'VEC3' },
        { bufferView: 2, byteOffset: 4, componentType: 5126, count: 1, type: 'SCALAR' },
      ],
    },
  };
};

const trackAssemblyAllocations = (input: CompiledGltf) => {
  const NativeUint8Array = globalThis.Uint8Array;
  const largeAllocations: number[] = [];
  const largeArrayConversions: number[] = [];
  const trackedFrom = new Proxy(NativeUint8Array.from, {
    apply(target, receiver, args) {
      const source = args[0];
      if (Array.isArray(source) && source.length >= rawSize) {
        largeArrayConversions.push(source.length);
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  globalThis.Uint8Array = new Proxy(NativeUint8Array, {
    construct(target, args) {
      const value = Reflect.construct(target, args) as Uint8Array;
      if (!(args[0] instanceof ArrayBuffer) && value.byteLength >= rawSize) {
        largeAllocations.push(value.byteLength);
      }
      return value;
    },
    get(target, key, receiver) {
      return key === 'from' ? trackedFrom : Reflect.get(target, key, receiver);
    },
  });
  try {
    return { result: encodeMeshoptBufferViews(input), largeAllocations, largeArrayConversions };
  } finally {
    globalThis.Uint8Array = NativeUint8Array;
  }
};

const verifyFixture = async (pool: boolean, expectedGlbHash: string): Promise<void> => {
  const input = makeFixture(pool);
  const { result, largeAllocations, largeArrayConversions } = trackAssemblyAllocations(input);
  assert.notEqual(result, input, 'fixture must exercise accepted compression');
  assert.deepEqual(
    largeArrayConversions,
    [],
    'assembly must not materialize a byte-sized number array',
  );
  assert.deepEqual(
    largeAllocations,
    [result.binary.byteLength],
    'only the final BIN buffer is allocated',
  );
  const glb = buildGlb(result.document, result.binary);
  // Captured before changing assembly. Includes view order, offsets, and alignment padding.
  assert.equal(createHash('sha256').update(glb).digest('hex'), expectedGlbHash);
  const repeated = encodeMeshoptBufferViews(input);
  assert.deepEqual(buildGlb(repeated.document, repeated.binary), glb);
  const report = await validator.validateBytes(glb);
  assert.equal(
    report.issues.numErrors + report.issues.numWarnings,
    0,
    JSON.stringify(report.issues.messages),
  );
  const parsed = parseGlbContainer<GltfDocument>(glb)!;
  const views = parsed.gltf.bufferViews!;
  const inputViews = input.document.bufferViews!;
  for (const i of [0, 1]) {
    const inputView = inputViews[input.document.accessors![i]!.bufferView]!;
    const original = input.binary.subarray(
      inputView.byteOffset!,
      inputView.byteOffset! + inputView.byteLength,
    );
    const view = views[parsed.gltf.accessors![i]!.bufferView]!;
    const extension = view.extensions?.EXT_meshopt_compression;
    assert.ok(extension);
    const encoded = parsed.binChunk.subarray(
      extension.byteOffset,
      extension.byteOffset + extension.byteLength,
    );
    assert.deepEqual(
      encoded,
      MeshoptEncoder.encodeGltfBuffer(original, vertexCount, vertexStride, 'ATTRIBUTES'),
    );
    const decoded = new Uint8Array(view.byteLength);
    MeshoptDecoder.decodeGltfBuffer(
      decoded,
      extension.count,
      extension.byteStride,
      encoded,
      extension.mode,
    );
    assert.deepEqual(decoded, original);
  }

  const accessor = parsed.gltf.accessors![2]!;
  const rawHead = views[pool ? accessor.bufferView : 0]!;
  const rawTail = views[accessor.bufferView]!;
  const rawTailOffset = rawTail.byteOffset! + accessor.byteOffset! - 4;
  assert.equal(views.length, pool ? 3 : 4);
  assert.deepEqual(
    parsed.binChunk.subarray(rawHead.byteOffset!, rawHead.byteOffset! + rawSize + 1),
    input.binary.subarray(inputViews[0]!.byteOffset!, inputViews[0]!.byteOffset! + rawSize + 1),
  );
  assert.deepEqual(
    parsed.binChunk.subarray(rawTailOffset, rawTailOffset + rawSize + 3),
    input.binary.subarray(inputViews[2]!.byteOffset!, inputViews[2]!.byteOffset! + rawSize + 3),
  );
};

const run = async (): Promise<void> => {
  await verifyFixture(false, '0e4d3ddca8fdc51dd8bb729b444d83e0795b0e6c54743bf215add34829ea6756');
  await verifyFixture(true, '0e7b39d87e1c2db38eda6aba080c328e03453e4f5877ba731c96464e2188481c');
};
const pending = run();
globalThis.__ashfoxEngineTestPromises?.push(pending);
