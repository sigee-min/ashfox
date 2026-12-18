import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { align4 } from '@ashfox/internal-contracts';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import type { CompiledGltf, GltfDocument } from '../../src/export/targets/gltf/contract';
import { glbByteLength } from '../../src/export/targets/gltf/mesh/binary';
import { buildGlb, parseGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import {
  compressGltfWithMeshoptSync,
  decodeMeshoptGltfView,
  encodeMeshoptGltfView,
  meshoptDecodedSize,
  MAX_DECODED_VIEW_BYTES,
  waitForMeshoptEncoder,
  type MeshoptViewSpec,
} from '../../src/export/targets/gltf/mesh/meshopt';
import { addConsumer, verifyIndexed, verifyMeshRanges } from '../support/meshopt';
import { registerTest } from '../support/pending';
import { assertValidGlb } from './fixture';

for (const [input, expected] of [
  [0, 0],
  [1, 4],
  [4, 4],
  [13, 16],
  [0x7fffffff, 0x80000000],
] as const) {
  assert.equal(align4(input), expected);
}
assert.equal(glbByteLength(2, 0x7fffffff), 0x80000020);
assert.equal(glbByteLength(4, 0xffffffdc), 0xfffffffc);
for (const invalid of [0xffffffdd, -1, 1.25, Number.NaN, Number.MAX_SAFE_INTEGER]) {
  assert.throws(() => glbByteLength(4, invalid), RangeError);
}
assert.throws(() => glbByteLength(0xffffffff, 0), RangeError);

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

const verifyFixture = async (pool: boolean, expectedGlbHash: string): Promise<void> => {
  const input = makeFixture(pool);
  const result = compressGltfWithMeshoptSync(input);
  assert.notEqual(result, input, 'fixture must exercise accepted compression');
  const glb = buildGlb(result.document, result.binary);
  assert.equal(createHash('sha256').update(glb).digest('hex'), expectedGlbHash);
  const repeated = compressGltfWithMeshoptSync(input);
  assert.deepEqual(buildGlb(repeated.document, repeated.binary), glb);
  await assertValidGlb(glb, 'meshopt', { allowWarnings: false });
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

const verifyContracts = () => {
  const triangles: MeshoptViewSpec = { mode: 'TRIANGLES', count: 3, byteStride: 2 };
  const invalid: MeshoptViewSpec[] = [
    { ...triangles, count: 4 },
    { ...triangles, filter: 'EXPONENTIAL' },
    { ...triangles, byteStride: 1 },
    { mode: 'ATTRIBUTES', byteStride: 4, count: 1, filter: 'QUATERNION' },
    { mode: 'ATTRIBUTES', byteStride: 12, count: 1, filter: 'OCTAHEDRAL' },
  ];
  const raw = new Uint8Array(12);
  for (const spec of invalid) {
    assert.equal(decodeMeshoptGltfView(raw, spec), null);
    assert.equal(encodeMeshoptGltfView(raw.subarray(0, spec.count * spec.byteStride), spec), null);
  }
  assert.equal(encodeMeshoptGltfView(raw.subarray(0, 5), triangles), null);
  const limit = Math.floor(MAX_DECODED_VIEW_BYTES / 6) * 3;
  assert.equal(meshoptDecodedSize({ ...triangles, count: limit }), limit * 2);
  assert.equal(meshoptDecodedSize({ ...triangles, count: limit + 3 }), null);
  for (const spec of [
    triangles,
    { ...triangles, byteStride: 4 },
    { mode: 'INDICES', count: 2, byteStride: 2 },
    { mode: 'ATTRIBUTES', count: 1, byteStride: 256, filter: 'NONE' },
  ] as const) {
    const source = new Uint8Array(spec.count * spec.byteStride);
    const encoded = encodeMeshoptGltfView(source, spec);
    assert.ok(encoded);
    assert.deepEqual(decodeMeshoptGltfView(encoded, spec), source);
  }
};

const verifyReorder = (imageSize: number, count: number, shared = false) => {
  const indexStart = count * 12;
  const imageStart = align4(indexStart + count * (shared ? 4 : 2));
  const binary = new Uint8Array(imageStart + imageSize);
  const positions = new Float32Array(binary.buffer, 0, count * 3);
  const indices = new Uint16Array(binary.buffer, indexStart, count);
  for (let i = 0; i < count; i++) {
    positions[i * 3] = i;
    indices[i] = count - 1 - i;
  }
  binary.fill(0x57, imageStart);
  const input: CompiledGltf = {
    binary,
    document: {
      asset: { version: '2.0', generator: 'reorder' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ mode: 4, attributes: { POSITION: 0 }, indices: 1 }] }],
      buffers: [{ byteLength: binary.length }],
      bufferViews: [
        { buffer: 0, byteLength: indexStart, target: 34962 },
        { buffer: 0, byteOffset: indexStart, byteLength: count * 2, target: 34963 },
        { buffer: 0, byteOffset: imageStart, byteLength: imageSize },
      ],
      images: [{ bufferView: 2, mimeType: 'image/png' }],
      accessors: [
        { bufferView: 0, count, componentType: 5126, type: 'VEC3' },
        { bufferView: 1, count, componentType: 5123, type: 'SCALAR' },
      ],
    },
  };
  if (shared) addConsumer(input, indexStart, count);
  const snapshot = binary.slice();
  const reference = Uint32Array.from(indices);
  const [remap] = MeshoptEncoder.reorderMesh(reference, true, false);
  const result = compressGltfWithMeshoptSync(input);
  assert.deepEqual(binary, snapshot);
  const read = (id: number) => {
    const view = result.document.bufferViews![id]!;
    const ext = view.extensions?.EXT_meshopt_compression;
    const start = ext?.byteOffset ?? view.byteOffset ?? 0;
    const bytes = result.binary.subarray(start, start + (ext?.byteLength ?? view.byteLength));
    return ext ? decodeMeshoptGltfView(bytes, ext)! : bytes;
  };
  assert.equal(Boolean(result.document.extensionsUsed), count > 3);
  const vertexBytes = read(0);
  const vertices = new DataView(vertexBytes.buffer, vertexBytes.byteOffset);
  const data = read(1);
  const actual = new DataView(data.buffer, data.byteOffset);
  if (shared) {
    const bytes = read(3);
    const other = new DataView(bytes.buffer, bytes.byteOffset);
    verifyIndexed(vertices, actual, indices);
    verifyIndexed(vertices, other, new Uint16Array(binary.buffer, indexStart + count * 2, count));
  } else {
    for (let i = 0; i < count; i++) {
      assert.equal(vertices.getFloat32(remap[i]! * 12, true), i);
      assert.equal(actual.getUint16(i * 2, true), reference[i]);
    }
  }
  assert.deepEqual(read(2), snapshot.subarray(imageStart));
};

const verifyIncompressibleNoOp = () => {
  const binary = new Uint8Array(1024);
  for (let i = 0; i < binary.length; i += 32)
    binary.set(createHash('sha256').update(String(i)).digest(), i);
  const noisy: CompiledGltf = {
    binary,
    document: {
      asset: { version: '2.0', generator: 'incompressible' },
      scene: 0,
      scenes: [{ nodes: [] }],
      nodes: [],
      buffers: [{ byteLength: binary.length }],
      bufferViews: [{ buffer: 0, byteLength: binary.length, target: 34962 }],
      accessors: [{ bufferView: 0, count: binary.length / 4, componentType: 5126, type: 'SCALAR' }],
    },
  };
  assert.equal(compressGltfWithMeshoptSync(noisy), noisy);
};

const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  verifyContracts();
  verifyMeshRanges();
  verifyReorder(rawSize, 3);
  verifyReorder(rawSize, 300);
  verifyReorder(rawSize, 300, true);
  verifyIncompressibleNoOp();
  await verifyFixture(false, '0e4d3ddca8fdc51dd8bb729b444d83e0795b0e6c54743bf215add34829ea6756');
  await verifyFixture(true, '0e7b39d87e1c2db38eda6aba080c328e03453e4f5877ba731c96464e2188481c');
};
registerTest(run());
