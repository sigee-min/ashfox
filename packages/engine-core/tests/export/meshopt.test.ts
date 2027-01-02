import { addConsumer, verifyIndexed, verifyMeshRanges } from '../support/meshopt';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { align4 } from '@ashfox/internal-contracts';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import type { CompiledGltf } from '../../src/export/targets/gltf/contract';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { glbByteLength, GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { compileQuantizedGltfPrimitive } from '../../src/export/targets/gltf/mesh/primitive';
import {
  encodeGlbContainer,
  buildGlb,
  parseGlbContainer,
} from '../../src/export/targets/gltf/mesh/glb';
import {
  compressGltfWithMeshoptSync,
  decodeMeshoptGltfView,
  encodeMeshoptGltfView,
  meshoptDecodedSize,
  MAX_DECODED_VIEW_BYTES,
  waitForMeshoptEncoder,
  type MeshoptViewSpec,
} from '../../src/export/targets/gltf/mesh/meshopt';
import { inspectGlbSummary } from '../../src/export/targets/gltf/mesh/glbInspect';
import { assertValidGlb } from './fixture';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { exportModelProductToGlb } from '../project/harness';
import { compileActors } from '../support/actors';
import { parseGlb, readAccessor } from '../support/glb';
import { externalModel } from '../../src/export/targets/gltf/world/regional/maps';
import { registerTest } from '../support/pending';

for (const [input, expected] of [
  [0, 0],
  [1, 4],
  [2, 4],
  [3, 4],
  [4, 4],
  [5, 8],
  [8, 8],
  [13, 16],
  [1023, 1024],
  [1024, 1024],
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
    return { result: compressGltfWithMeshoptSync(input), largeAllocations, largeArrayConversions };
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
  const encode = MeshoptEncoder.encodeGltfBuffer;
  const decode = MeshoptDecoder.decodeGltfBuffer;
  const native = globalThis.Uint8Array;
  let calls = 0;
  let allocations = 0;
  const reject = (): never => {
    calls++;
    throw new Error('unexpected codec call');
  };
  MeshoptEncoder.encodeGltfBuffer = reject;
  MeshoptDecoder.decodeGltfBuffer = reject;
  globalThis.Uint8Array = new Proxy(native, {
    construct(target, args) {
      if (typeof args[0] === 'number') allocations++;
      return Reflect.construct(target, args);
    },
  });
  try {
    for (const spec of invalid) {
      assert.equal(decodeMeshoptGltfView(raw, spec), null);
      assert.equal(
        encodeMeshoptGltfView(raw.subarray(0, spec.count * spec.byteStride), spec),
        null,
      );
    }
    for (const length of [5, 7])
      assert.equal(encodeMeshoptGltfView(raw.subarray(0, length), triangles), null);
    for (const filter of ['OCTAHEDRAL', 'QUATERNION', 'EXPONENTIAL'] as const)
      assert.equal(
        encodeMeshoptGltfView(raw.subarray(0, 8), {
          mode: 'ATTRIBUTES',
          count: 1,
          byteStride: 8,
          filter,
        }),
        null,
      );
  } finally {
    globalThis.Uint8Array = native;
    MeshoptEncoder.encodeGltfBuffer = encode;
    MeshoptDecoder.decodeGltfBuffer = decode;
  }
  assert.equal(calls, 0);
  assert.equal(allocations, 0);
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
  // A native slice bypasses the global constructor proxy.
  binary.slice = () => assert.fail('unexpected source BIN clone');
  const { result, largeAllocations } = trackAssemblyAllocations(input);
  Reflect.deleteProperty(binary, 'slice');
  assert.deepEqual(binary, snapshot);
  assert.deepEqual(largeAllocations, [result.binary.byteLength]);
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
  } else
    for (let i = 0; i < count; i++) {
      assert.equal(vertices.getFloat32(remap[i]! * 12, true), i);
      assert.equal(actual.getUint16(i * 2, true), reference[i]);
    }
  assert.deepEqual(read(2), snapshot.subarray(imageStart));
};

const verifySelection = () => {
  const outcomes = new Set<number>();
  for (let count = 48; count <= 90; count++) {
    let reads = 0;
    const size = count * 4;
    const binary = new Uint8Array(size + rawSize + 1);
    const input: CompiledGltf = {
      binary,
      document: {
        asset: {
          version: '2.0',
          get generator() {
            reads++;
            return '計測' + 'x'.repeat(count % 4);
          },
        },
        scene: 0,
        scenes: [{ nodes: [] }],
        nodes: [],
        buffers: [{ byteLength: binary.length }],
        bufferViews: [
          { buffer: 0, byteLength: size, target: 34962 },
          { buffer: 0, byteOffset: size, byteLength: rawSize + 1 },
        ],
        accessors: [{ bufferView: 0, count, componentType: 5126, type: 'SCALAR' }],
      },
    };
    const compressed = MeshoptEncoder.encodeGltfBuffer(
      binary.subarray(0, size),
      count,
      4,
      'ATTRIBUTES',
    );
    const offset = align4(compressed.length);
    const planned = new Uint8Array(offset + rawSize + 1);
    planned.set(compressed);
    const candidate: GltfDocument = {
      ...input.document,
      buffers: [{ byteLength: planned.length }, { byteLength: binary.length }],
      bufferViews: [
        {
          buffer: 1,
          byteLength: size,
          target: 34962,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0,
              byteOffset: 0,
              byteLength: compressed.length,
              byteStride: 4,
              count,
              mode: 'ATTRIBUTES',
            },
          },
        },
        { buffer: 0, byteOffset: offset, byteLength: rawSize + 1 },
      ],
      extensionsUsed: ['EXT_meshopt_compression'],
      extensionsRequired: ['EXT_meshopt_compression'],
    };
    const expected = buildGlb(candidate, planned);
    const delta = expected.length - buildGlb(input.document, binary).length;
    outcomes.add(Math.sign(delta));
    reads = 0;
    const { result, largeAllocations } = trackAssemblyAllocations(input);
    assert.equal(reads, 1);
    assert.deepEqual(largeAllocations, delta < 0 ? [planned.length] : []);
    if (delta < 0) assert.deepEqual(buildGlb(result.document, result.binary), expected);
    else assert.equal(result, input);
  }
  assert.equal(outcomes.size, 3);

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

const verifySharedMesh = (size: number) => {
  const nodes = Array.from({ length: size }, (_, i) => ({
    mesh: 0,
    extras: { ashfoxTier: i % 3 },
    children: i === 0 ? [1] : [],
    extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } },
  }));
  const bytes = encodeGlbContainer(
    {
      nodes,
      scenes: [{ nodes: [...nodes.keys(), 0] }],
      meshes: [
        { primitives: Array.from({ length: size }, () => ({ attributes: { POSITION: 0 } })) },
      ],
      accessors: [{ count: 6 }, { count: 2 }],
    },
    new Uint8Array(),
  );
  const parse = JSON.parse;
  let reads = 0;
  JSON.parse = (text: string) =>
    parse(text, (key, value) => {
      if (key === 'primitives')
        return new Proxy(value, {
          get(target, key, receiver) {
            if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
            return Reflect.get(target, key, receiver);
          },
        });
      return value;
    });
  try {
    const summary = inspectGlbSummary(bytes);
    assert.equal(reads, size);
    assert.equal(summary.triangles, size * 4 * (size / 3));
    assert.equal(summary.vertices, size * 12 * (size / 3));
    assert.deepEqual(summary.lods, ['LOD0', 'LOD1', 'LOD2']);
  } finally {
    JSON.parse = parse;
  }
};

const verifyPackedBounds = (): void => {
  const countReads = (arr: readonly number[]) => {
    let reads = 0;
    const proxy = new Proxy(arr, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop)) reads++;
        return Reflect.get(target, prop, receiver);
      },
    });
    return { proxy, get: () => reads };
  };
  const qPos = [-1, -0, 1, -0.5, 0, 0.5, 0.25, -0.25, 0.25];
  const norms = [0, 1, 0, 0, -1, 0, 1, 0, 0];
  const qRead = countReads(qPos);
  const origRound = Math.round;
  let rounds = 0;
  Math.round = (x) => {
    rounds++;
    return origRound(x);
  };
  const qw = new GltfBinaryWriter();
  let qAttr;
  try {
    qAttr = qw.addInterleavedVertexAccessors(qRead.proxy, norms, [0, 0, 0.5, 1, 1, 0], [0, 1, 256]);
  } finally {
    Math.round = origRound;
  }
  // 1x pre-layout allNormalizedSigned + 1x combined write/bounds (no post-pack rescan).
  assert.equal(qRead.get(), qPos.length * 2);
  // 1x qNorm per quantized pos (9), norm (9), uv (6), and 1x Math.round per joint (3).
  assert.equal(rounds, qPos.length + norms.length + 6 + 3);
  const qDoc = qw.assembleDocument({ name: 'q', nodes: [{ mesh: 0 }] });
  assert.deepEqual(qDoc.document.extensionsUsed, ['KHR_mesh_quantization']);
  const qAcc = qDoc.document.accessors![qAttr.position]!;
  assert.deepEqual(qAcc.min, [-32767, -8192, 8192]);
  assert.deepEqual(qAcc.max, [8192, 0, 32767]);
  assert.equal(qDoc.document.accessors![qAttr.joints!]!.componentType, 5123);
  assert.equal(qDoc.document.accessors![qAttr.weights!]!.componentType, 5121);
  assert.equal(qDoc.document.bufferViews![qAcc.bufferView!]!.byteStride! % 4, 0);
  const wView = new DataView(qDoc.binary.buffer, qDoc.binary.byteOffset);
  assert.equal(wView.getUint8(qDoc.document.accessors![qAttr.weights!]!.byteOffset!), 255);
  assert.equal(wView.getInt16(0, true), -32767);
  assert.equal(Object.is(wView.getInt16(2, true), 0), true);
  assert.equal(wView.getInt16(4, true), 32767);

  // Raw float position + bounded float accessor: single read, raw extrema, -0 & degenerate bounds.
  const rawPos = [12.5, -0, 3, 12.5, -0, 3];
  const rawFloat = [2, -4, 0.5, 2, -4, 0.5];
  const rawRead = countReads(rawPos);
  const floatRead = countReads(rawFloat);
  const rw = new GltfBinaryWriter();
  const rAttr = rw.addInterleavedVertexAccessors(
    rawRead.proxy,
    [0, 2, 0, 0, 2, 0],
    undefined,
    undefined,
    undefined,
    undefined,
    false,
  );
  const fAccIdx = rw.addFloatAccessor(floatRead.proxy, 3, true);
  const rDoc = rw.assembleDocument({ name: 'r', nodes: [] });
  assert.equal(rawRead.get(), rawPos.length);
  assert.equal(floatRead.get(), rawFloat.length);
  assert.equal(rDoc.document.extensionsUsed, undefined);
  assert.deepEqual(rDoc.document.accessors![rAttr.position]!.min, [12.5, -0, 3]);
  assert.deepEqual(rDoc.document.accessors![rAttr.position]!.max, [12.5, -0, 3]);
  assert.equal(Object.is(rDoc.document.accessors![rAttr.position]!.min![1], -0), true);
  assert.deepEqual(rDoc.document.accessors![fAccIdx]!.min, [2, -4, 0.5]);
  assert.deepEqual(rDoc.document.accessors![fAccIdx]!.max, [2, -4, 0.5]);

  // Empty accessors omit min/max; non-empty NaN propagates identically to Math.min/max.
  const ew = new GltfBinaryWriter();
  const eAttr = ew.addInterleavedVertexAccessors([], [], []);
  const eFloat = ew.addFloatAccessor([], 3, true);
  const nanAcc = ew.addFloatAccessor([Number.NaN, 1, 2, -1], 2, true);
  const eDoc = ew.assembleDocument({ name: 'e', nodes: [] });
  assert.equal('min' in eDoc.document.accessors![eAttr.position]!, false);
  assert.equal('max' in eDoc.document.accessors![eAttr.position]!, false);
  assert.equal('min' in eDoc.document.accessors![eFloat]!, false);
  assert.equal('max' in eDoc.document.accessors![eFloat]!, false);
  assert.ok(Number.isNaN(eDoc.document.accessors![nanAcc]!.min![0]));
  assert.ok(Number.isNaN(eDoc.document.accessors![nanAcc]!.max![0]));

  // Scaled UV packing (uvScale=256): single read on pre-classified write, 0/1 normalized,
  // 65535 boundary, fractional weld parity, and out-of-range/non-finite rejection.
  const sRead = countReads([0, 0, 1, 0, 0, 1]);
  const sw = new GltfBinaryWriter();
  const sAttr = sw.addInterleavedVertexAccessors(
    qPos,
    norms,
    sRead.proxy,
    undefined,
    undefined,
    undefined,
    true,
    undefined,
    true,
    256,
    'integer',
  );
  assert.equal(sRead.get(), 6);
  const sDoc = sw.assembleDocument({ name: 's', nodes: [] });
  const sUv = sDoc.document.accessors![sAttr.uv!]!;
  assert.equal(sUv.componentType, 5123);
  assert.equal(sUv.normalized, undefined);
  const sView = new DataView(sDoc.binary.buffer, sDoc.binary.byteOffset);
  assert.equal(
    sView.getUint16(
      sUv.byteOffset! + sDoc.document.bufferViews![sUv.bufferView!]!.byteStride!,
      true,
    ),
    256,
  );

  const packScaled = (uvs: number[], pos?: number[], idx?: number[]) => {
    const pw = new GltfBinaryWriter();
    const p = pos ?? [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1];
    const n = Array.from({ length: p.length }, (_, i) => (i % 3 === 1 ? 1 : 0));
    const prim = compileQuantizedGltfPrimitive(
      pw,
      p,
      n,
      uvs,
      idx ?? [0, 1, 2, 0, 2, 3],
      { center: [0.5, 0, 0.5], halfExtent: [0.5, 1, 0.5] },
      (tr) => {
        if (tr) throw new Error('Chunk terrain UVs exceed the fixed-point encoding range');
        return 0;
      },
      undefined,
      () => false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      256,
    );
    return { doc: pw.assembleDocument({ name: 't', nodes: [] }), prim };
  };
  const nExact = packScaled([0, 0, 1 / 256, 0, 0, 1 / 256, 0, 0]);
  const neAcc = nExact.doc.document.accessors![nExact.prim.attributes.TEXCOORD_0!]!;
  assert.equal(neAcc.normalized, true);
  const neView = new DataView(nExact.doc.binary.buffer, nExact.doc.binary.byteOffset);
  const neStride = nExact.doc.document.bufferViews![neAcc.bufferView!]!.byteStride!;
  assert.deepEqual(
    [0, 1, 2, 3].map((i) => neView.getUint16(i * neStride + neAcc.byteOffset!, true)),
    [0, 65535, 0, 0],
  );
  const nRes = packScaled([0, 0, 1 / 256, 0, 0.002, 0, 0, -0.4 / 256]);
  const nAcc = nRes.doc.document.accessors![nRes.prim.attributes.TEXCOORD_0!]!;
  assert.equal(nAcc.normalized, true);
  const nView = new DataView(nRes.doc.binary.buffer, nRes.doc.binary.byteOffset);
  const nStride = nRes.doc.document.bufferViews![nAcc.bufferView!]!.byteStride!;
  assert.deepEqual(
    [0, 1, 2, 3].map((i) => nView.getUint16(i * nStride + nAcc.byteOffset!, true)),
    [0, 65535, 65535, 0],
  );
  const bRes = packScaled([0, 0, 65535 / 256, 0, 65535.4 / 256, 0, 0, 0]);
  const bAcc = bRes.doc.document.accessors![bRes.prim.attributes.TEXCOORD_0!]!;
  assert.equal(bAcc.normalized, undefined);
  const bView = new DataView(bRes.doc.binary.buffer, bRes.doc.binary.byteOffset);
  const bStride = bRes.doc.document.bufferViews![bAcc.bufferView!]!.byteStride!;
  assert.equal(bView.getUint16(bStride + bAcc.byteOffset!, true), 65535);
  assert.equal(bView.getUint16(2 * bStride + bAcc.byteOffset!, true), 65535);
  for (const bad of [65535.6 / 256, -0.6 / 256, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => packScaled([0, 0, bad, 0, 0, 0, 0, 0]), /fixed-point encoding range/);
  }
  const wRes = packScaled(
    [0.0001, 0, 1, 0, 1, 1, 0.0002, 0, 1, 0, 0, 1],
    [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [0, 1, 2, 3, 4, 5],
  );
  assert.equal(wRes.doc.document.accessors![wRes.prim.attributes.POSITION!]!.count, 4);
};

// A map with a side of no whole block is stored at the next one, its UVs on the same texels.
const verifyBlockMaps = async (): Promise<void> => {
  const source = VALID_ASSET_SOURCE.replace('atlas = (16px, 8px)', 'atlas = (19px, 9px)');
  const product = compileActors({ wolf: source })[0]!;
  const exportOptions = { includeLods: false };
  const { bytes } = await exportModelProductToGlb(product, { exportOptions });
  const out = await externalModel(bytes);
  assert.deepEqual([out.images[0]!.width, out.images[0]!.height], [20, 12]);
  const [before, after] = [bytes, out.glb].map((glb) => {
    const { doc, bin } = parseGlb(glb);
    return readAccessor(doc, bin, doc.meshes![0]!.primitives[0]!.attributes.TEXCOORD_0!);
  });
  for (const [i, uv] of before!.entries())
    assert.ok(Math.abs(after![i]! * (i % 2 ? 12 : 20) - uv * (i % 2 ? 9 : 19)) < 0.01);
};

const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  verifyContracts();
  verifyMeshRanges();
  for (const scale of [1, 2]) {
    verifyReorder(rawSize * scale, 3);
    verifyReorder(rawSize * scale, 300);
    verifyReorder(rawSize * scale, 300 * scale, true);
    verifySharedMesh(12 * scale);
  }
  verifySelection();
  await verifyFixture(false, '0e4d3ddca8fdc51dd8bb729b444d83e0795b0e6c54743bf215add34829ea6756');
  await verifyFixture(true, '0e7b39d87e1c2db38eda6aba080c328e03453e4f5877ba731c96464e2188481c');
  verifyPackedBounds();
  await verifyBlockMaps();
};
registerTest(run());
