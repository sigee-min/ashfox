import { MeshoptEncoder } from 'meshoptimizer';
import { compressGltfWithMeshoptSync } from '../../src/export/targets/gltf/mesh/meshopt';
import {
  WORLD_LIGHT_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../library/sdk/spec/worldManifest';

import assert from 'node:assert/strict';
import type { CompiledGltf } from '../../src/export/targets/gltf/contract';
export const addConsumer = (input: CompiledGltf, indexStart: number, count: number) => {
  // An omitted mode defaults to triangles but bypasses the reorder pass.
  const byteOffset = indexStart + count * 2;
  const other = new Uint16Array(input.binary.buffer, byteOffset, count);
  for (let i = 0; i < count; i++) other[i] = i;
  const bufferView = input.document.bufferViews!.length;
  input.document.bufferViews!.push({
    buffer: 0,
    byteOffset,
    byteLength: count * 2,
    target: 34963,
  });
  const indices = input.document.accessors!.length;
  input.document.accessors!.push({ bufferView, count, componentType: 5123, type: 'SCALAR' });
  input.document.meshes![0]!.primitives.push({ attributes: { POSITION: 0 }, indices });
};
// Meshopt can cyclically rotate a triangle without changing its winding.
export const verifyIndexed = (vertices: DataView, indices: DataView, expected: Uint16Array) => {
  const position = (i: number) => vertices.getFloat32(indices.getUint16(i * 2, true) * 12, true);
  for (let i = 0; i < expected.length; i += 3) {
    const triangle = [position(i), position(i + 1), position(i + 2)];
    const start = triangle.indexOf(expected[i]!);
    assert.ok(start >= 0);
    assert.equal(triangle[(start + 1) % 3], expected[i + 1]);
    assert.equal(triangle[(start + 2) % 3], expected[i + 2]);
  }
};
const triangle = (wide: boolean, faces: boolean): CompiledGltf => {
  const binary = new Uint8Array(96);
  new Float32Array(binary.buffer, 0, 12).set([0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0]);
  const indices = wide
    ? new Uint32Array(binary.buffer, 48, 3)
    : new Uint16Array(binary.buffer, 48, 3);
  indices.set([2, 1, 0]);
  const input: CompiledGltf = {
    binary,
    document: {
      asset: { version: '2.0', generator: 'mesh ranges' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      buffers: [{ byteLength: binary.length }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
      bufferViews: [
        { buffer: 0, byteLength: 36, target: 34962 },
        { buffer: 0, byteOffset: 48, byteLength: indices.byteLength, target: 34963 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, type: 'VEC3', count: 3 },
        { bufferView: 1, componentType: wide ? 5125 : 5123, type: 'SCALAR', count: 3 },
      ],
    },
  };
  if (faces) {
    const attributes = input.document.meshes![0]!.primitives[0]!.attributes;
    attributes[WORLD_SKY_EDGE_ATTRIBUTE] = 2;
    attributes[WORLD_LIGHT_ST_ATTRIBUTE] = 3;
    for (const id of [2, 3]) {
      const byteOffset = 60 + (id - 2) * 12;
      input.document.bufferViews!.push({
        buffer: 0,
        byteOffset,
        byteLength: 12,
        byteStride: 4,
        target: 34962,
      });
      input.document.accessors!.push({
        bufferView: id,
        count: 3,
        componentType: 5121,
        type: 'VEC4',
        normalized: id === 2,
      });
      binary.set([10, 0, 1, 1, 11, 0, 1, 1, 12, 0, 1, 1], byteOffset);
    }
  }
  return input;
};

const checkAlias = (byteOffset: number) => {
  const input = triangle(false, false);
  const { bufferViews, accessors, meshes } = input.document;
  bufferViews!.push({ ...bufferViews![0]!, byteOffset });
  accessors!.push({ ...accessors![0]!, bufferView: 2 });
  addConsumer(input, 48, 3);
  meshes![0]!.primitives[1]!.attributes.POSITION = 2;
  const snapshot = input.binary.slice();
  const result = compressGltfWithMeshoptSync(input);
  assert.deepEqual(result.binary, snapshot);
  assert.deepEqual(input.binary, snapshot);
  const bytes = new DataView(result.binary.buffer);
  verifyIndexed(bytes, new DataView(bytes.buffer, 48), new Uint16Array([2, 1, 0]));
  const first = byteOffset / 12;
  verifyIndexed(
    new DataView(bytes.buffer, byteOffset),
    new DataView(bytes.buffer, 54),
    new Uint16Array([first, first + 1, first + 2]),
  );
};

const invalidIndex = (wide: boolean, faces: boolean, offset: number) => {
  const input = triangle(wide, faces);
  const data = new DataView(input.binary.buffer);
  if (wide) data.setUint32(48 + offset * 4, 3, true);
  else data.setUint16(48 + offset * 2, 3, true);
  const { reorderMesh, encodeGltfBuffer } = MeshoptEncoder;
  const reject = (): never => assert.fail('invalid vertex reached meshopt');
  try {
    MeshoptEncoder.reorderMesh = reject;
    MeshoptEncoder.encodeGltfBuffer = reject;
    assert.equal(compressGltfWithMeshoptSync(input), input);
  } finally {
    MeshoptEncoder.reorderMesh = reorderMesh;
    MeshoptEncoder.encodeGltfBuffer = encodeGltfBuffer;
  }
};

export const verifyMeshRanges = () => {
  for (const offset of [0, 12]) checkAlias(offset);
  for (const wide of [false, true])
    for (const faces of [false, true]) {
      for (const i of [0, 1, 2]) invalidIndex(wide, faces, i);
      const input = triangle(wide, faces);
      const { binary } = compressGltfWithMeshoptSync(input);
      const data = new DataView(binary.buffer);
      assert.equal(data.getFloat32(0, true), 2);
      for (let i = 0; i < 3; i++) {
        const index = wide ? data.getUint32(48 + 4 * i, true) : data.getUint16(48 + 2 * i, true);
        assert.equal(data.getFloat32(index * 12, true), 2 - i);
        if (faces) for (const start of [60, 72]) assert.equal(binary[start + index * 4], 12 - i);
      }
    }
};
