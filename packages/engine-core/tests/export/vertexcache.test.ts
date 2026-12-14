import assert from 'node:assert/strict';
import {
  optimizeVertexCache,
  remapVertexAttribute,
  vertexFetchRemap,
} from '../../src/export/targets/gltf/mesh/vertexCache';
import { quantizeWeightBytes } from '../../src/export/targets/gltf/mesh/weightBytes';
import { compileGltfPrimitive } from '../../src/export/targets/gltf/mesh/primitive';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';

/** Shared-vertex grid whose triangles are emitted in a cache-hostile scattered order. */
const scatteredGrid = (size: number): { indices: number[]; vertexCount: number } => {
  const quads: number[][] = [];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const v = y * (size + 1) + x;
      quads.push([v, v + 1, v + size + 1], [v + 1, v + size + 2, v + size + 1]);
    }
  }
  const order = quads.map((_, i) => (i * 7919) % quads.length);
  return { indices: order.flatMap((i) => quads[i]!), vertexCount: (size + 1) * (size + 1) };
};

const triangleKeys = (indices: ArrayLike<number>, labels: (v: number) => string): string[] => {
  const keys: string[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const corners = [labels(indices[i]!), labels(indices[i + 1]!), labels(indices[i + 2]!)];
    const start = corners.indexOf([...corners].sort()[0]!);
    keys.push([0, 1, 2].map((k) => corners[(start + k) % 3]).join('|'));
  }
  return keys.sort();
};

const grid = scatteredGrid(24);
// Independent FIFO simulation using the actual resident vertices.
function fifoCacheMissRatio(indices: ArrayLike<number>, capacity: number) {
  const cache: number[] = [];
  let misses = 0;
  for (const v of Array.from(indices)) {
    if (cache.includes(v)) continue;
    misses++;
    if (cache.length === capacity) cache.shift();
    cache.push(v);
  }
  return misses / (indices.length / 3);
}
const before16 = fifoCacheMissRatio(grid.indices, 16);
const before32 = fifoCacheMissRatio(grid.indices, 32);
const order = optimizeVertexCache(grid.indices, grid.vertexCount);
const after16 = fifoCacheMissRatio(order.indices, 16);
const after32 = fifoCacheMissRatio(order.indices, 32);
assert.ok(after16 < before16 * 0.5, `ACMR16 ${before16} -> ${after16}`);
assert.ok(after32 < before32 * 0.5, `ACMR32 ${before32} -> ${after32}`);
assert.ok(after16 < 1, `shared grid ACMR16 should drop below 1 (got ${after16})`);

// The triangle set (with winding) is preserved under the vertex remap.
assert.ok(order.remap !== null);
const inverse = new Uint32Array(grid.vertexCount);
order.remap.forEach((next, old) => (inverse[next] = old));
assert.deepEqual(
  triangleKeys(order.indices, (v) => String(inverse[v])),
  triangleKeys(grid.indices, (v) => String(v)),
);

// Vertex fetch order: first uses are sequential after the remap.
let expected = 0;
const seen = new Set<number>();
for (const v of order.indices) {
  if (seen.has(v)) continue;
  seen.add(v);
  assert.equal(v, expected);
  expected += 1;
}

// Determinism.
assert.deepEqual(optimizeVertexCache(grid.indices, grid.vertexCount), order);
assert.deepEqual(optimizeVertexCache([...grid.indices], grid.vertexCount).indices, order.indices);

// Already-optimal disjoint quads are left untouched (no remap, same order).
const quads = Array.from({ length: 8 }, (_, q) => [
  4 * q,
  4 * q + 1,
  4 * q + 2,
  4 * q,
  4 * q + 2,
  4 * q + 3,
]).flat();
const untouched = optimizeVertexCache(quads, 32);
assert.equal(untouched.remap, null);
assert.deepEqual([...untouched.indices], quads);
assert.equal(vertexFetchRemap(quads, 32), null);

// Unreferenced vertices are kept (appended in original order); invalid input passes through.
const sparse = vertexFetchRemap([2, 3, 4, 2, 4, 5], 7)!;
assert.deepEqual([...sparse], [4, 5, 0, 1, 2, 3, 6]);
assert.deepEqual(
  remapVertexAttribute([0, 10, 20, 30, 40, 50, 60], 1, sparse),
  [20, 30, 40, 50, 0, 10, 60],
);
assert.equal(optimizeVertexCache([0, 1, 9, 0, 9, 1], 3).remap, null);

// Portable primitives get the reorder; streams stay aligned per vertex.
const positions = Array.from({ length: grid.vertexCount }, (_, v) => [v, v * 2, v * 3]).flat();
const normals = Array.from({ length: grid.vertexCount }, () => [0, 1, 0]).flat();
const joints = Array.from({ length: grid.vertexCount }, (_, v) => v % 200);
const writer = new GltfBinaryWriter();
const primitive = compileGltfPrimitive(
  writer,
  positions,
  normals,
  undefined,
  joints,
  undefined,
  grid.indices,
);
const binary = writer.toUint8Array();
const view = (accessor: number) => {
  const a = writer.state.accessors[accessor]!;
  const bv = writer.state.bufferViews[a.bufferView]!;
  return { a, bv, dv: new DataView(binary.buffer, (bv.byteOffset ?? 0) + (a.byteOffset ?? 0)) };
};
const idx = view(primitive.indices!);
assert.equal(idx.a.componentType, 5123, 'UNSIGNED_SHORT indices when vertexCount <= 65535');
const emitted = Array.from({ length: idx.a.count }, (_, i) => idx.dv.getUint16(i * 2, true));
assert.ok(fifoCacheMissRatio(emitted, 16) === after16);
const pos = view(primitive.attributes.POSITION!);
const jnt = view(primitive.attributes.JOINTS_0!);
const wgt = view(primitive.attributes.WEIGHTS_0!);
assert.equal(jnt.a.componentType, 5121, 'UNSIGNED_BYTE joints when max joint <= 255');
assert.equal(wgt.a.componentType, 5121);
assert.equal(wgt.a.normalized, true);
for (let v = 0; v < grid.vertexCount; v += 1) {
  const base = v * pos.bv.byteStride!;
  const original = pos.dv.getFloat32(base, true);
  assert.equal(pos.dv.getFloat32(base + 4, true), original * 2);
  assert.equal(jnt.dv.getUint8(base), original % 200, 'joints follow their vertex');
  const sum = [0, 1, 2, 3].reduce((s, k) => s + wgt.dv.getUint8(base + k), 0);
  assert.equal(sum, 255, 'WEIGHTS_0 must sum to 255');
}
assert.equal(primitive.attributes.TANGENT, undefined, 'no tangents without a normal map');

// Quantized primitives get the same deterministic order.
const quantizedWriter = new GltfBinaryWriter();
const kept = compileGltfPrimitive(
  quantizedWriter,
  positions.map((p) => p / 2000),
  normals,
  undefined,
  undefined,
  undefined,
  grid.indices,
);
const keptIndices = quantizedWriter.state.accessors[kept.indices!]!;
const keptView = quantizedWriter.state.bufferViews[keptIndices.bufferView]!;
const keptDv = new DataView(quantizedWriter.toUint8Array().buffer, keptView.byteOffset ?? 0);
assert.deepEqual(
  Array.from({ length: keptIndices.count }, (_, i) => keptDv.getUint16(i * 2, true)),
  emitted,
);

// Separate water and packed sky views must be byte-identical for equivalent vertex
// numberings even when the writer defers cache optimization to a later pass.
const assertDeferredSeparateViewByteParity = (
  extra: 'waterDepth' | 'waterCascade' | 'skyAccess' | 'skyExposure',
): void => {
  const posA = new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
  const posB = new Float64Array([0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0]);
  const nrm = new Float64Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvsA = new Float64Array([0, 0, 1, 0, 0, 1, 1, 1]);
  const uvsB = new Float64Array([0, 0, 0, 1, 1, 0, 1, 1]);
  const idxA = new Uint16Array([0, 1, 2, 2, 1, 3]);
  const idxB = new Uint16Array([0, 2, 1, 1, 2, 3]);
  const scalarA = new Float64Array([0.1, 0.2, 0.3, 0.4]);
  const scalarB = new Float64Array([0.1, 0.3, 0.2, 0.4]);
  const vec3A = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 0]);
  const vec3B = new Float64Array([1, 0, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0]);
  const compile = (pos: Float64Array, uvs: Float64Array, idx: Uint16Array, swapped: boolean) => {
    const w = new GltfBinaryWriter({ deferVertexCache: true });
    const prim = compileGltfPrimitive(
      w,
      pos,
      nrm,
      uvs,
      undefined,
      0,
      idx,
      undefined,
      undefined,
      undefined,
      extra === 'waterDepth' ? (swapped ? scalarB : scalarA) : undefined,
      extra === 'waterCascade' ? (swapped ? vec3B : vec3A) : undefined,
      extra === 'skyAccess' ? (swapped ? scalarB : scalarA) : undefined,
      extra === 'skyExposure' ? (swapped ? scalarB : scalarA) : undefined,
    );
    return { bytes: w.toUint8Array(), prim, writer: w };
  };
  const a = compile(posA, uvsA, idxA, false);
  const b = compile(posB, uvsB, idxB, true);
  assert.deepEqual(
    b.bytes,
    a.bytes,
    `deferred-cache ${extra} primitive must emit identical bytes for equivalent vertex numberings`,
  );
  const idxAcc = b.writer.state.accessors[b.prim.indices!]!;
  const idxView = b.writer.state.bufferViews[idxAcc.bufferView]!;
  const idxDv = new DataView(b.bytes.buffer, idxView.byteOffset ?? 0);
  assert.deepEqual(
    Array.from({ length: idxAcc.count }, (_, i) => idxDv.getUint16(i * 2, true)),
    [0, 1, 2, 2, 1, 3],
  );
};
assertDeferredSeparateViewByteParity('waterDepth');
assertDeferredSeparateViewByteParity('waterCascade');
assertDeferredSeparateViewByteParity('skyAccess');
assertDeferredSeparateViewByteParity('skyExposure');

// Weight quantization: largest remainder, exact 255 sums, deterministic ties.
const sum = (bytes: readonly number[]) => bytes.reduce((s, b) => s + b, 0);
assert.deepEqual(quantizeWeightBytes([1, 0, 0, 0]), [255, 0, 0, 0]);
assert.deepEqual(quantizeWeightBytes([1, 1, 1, 0]), [85, 85, 85, 0]);
assert.deepEqual(quantizeWeightBytes([0.25, 0.25, 0.25, 0.25]), [64, 64, 64, 63]);
assert.deepEqual(quantizeWeightBytes([0, 0, 0, 0]), [255, 0, 0, 0]);
assert.deepEqual(quantizeWeightBytes([-1, Number.NaN, 2, 0]), [0, 0, 255, 0]);
let seed = 12345;
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
for (let i = 0; i < 500; i += 1) {
  const weights = [random(), random(), random() * 0.01, random() * 3] as const;
  const bytes = quantizeWeightBytes(weights);
  assert.equal(sum(bytes), 255);
  const total = weights.reduce((s, w) => s + w, 0);
  bytes.forEach((b, k) => assert.ok(Math.abs(b - (weights[k]! / total) * 255) < 1));
}
