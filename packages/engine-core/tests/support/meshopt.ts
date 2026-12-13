import assert from 'node:assert/strict';
import type { CompiledGltf } from '../../src/export/targets/gltf/build';
export const addConsumer = (input: CompiledGltf, indexStart: number, count: number) => {
  // An omitted mode defaults to triangles but bypasses the reorder pass.
  const byteOffset = indexStart + count * 2;
  const other = new Uint16Array(input.binary.buffer, byteOffset, count);
  for (let i = 0; i < count; i++) other[i] = i;
  input.document.bufferViews!.push({
    buffer: 0,
    byteOffset,
    byteLength: count * 2,
    target: 34963,
  });
  input.document.accessors!.push({ bufferView: 3, count, componentType: 5123, type: 'SCALAR' });
  input.document.meshes![0]!.primitives.push({ attributes: { POSITION: 0 }, indices: 2 });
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
