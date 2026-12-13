import assert from 'node:assert/strict';
import type { GltfNode, GltfMesh } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';
import { type InstancedWorldProp } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { compileShowcaseWorld } from '../support/showworld';

const world = compileShowcaseWorld('lantern_harbor');
const poses: InstancedWorldProp[] = world.pois.map((p) => {
  assert.equal(p.asset, 'village_lantern');
  return {
    asset: 'village_lantern',
    position: p.position,
    rotationY: (p.facingDeg * Math.PI) / 180,
    scale: p.scale,
  };
});
assert.equal(poses.length, 10);
const write = (instanced: boolean) => {
  const writer = new GltfBinaryWriter();
  const nodes: GltfNode[] = [{}, {}, {}],
    meshes: GltfMesh[] = [];
  const result = appendCoalescedChunkScatter(
    poses,
    'harbor',
    writer,
    meshes,
    nodes,
    [0, 1, 2],
    { solid: 0, emissive: 1 },
    world.models,
    instanced,
  );
  assert.equal(result.usesInstancing, instanced);
  const bytes = writer.toUint8Array();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const read = (id: number, index: number, axis: number) => {
    const a = writer.state.accessors[id]!;
    const b = writer.state.bufferViews[a.bufferView]!;
    assert.equal(a.componentType, 5126);
    assert.ok(index < a.count);
    const stride = b.byteStride ?? (a.type === 'VEC4' ? 16 : 12);
    return view.getFloat32(
      (b.byteOffset ?? 0) + (a.byteOffset ?? 0) + index * stride + axis * 4,
      true,
    );
  };
  return { nodes, meshes, read, count: (id: number) => writer.state.accessors[id]!.count };
};
const gpu = write(true),
  merged = write(false);
// Mesh optimization can independently reorder or deduplicate each vertex stream.
const pointKey = (x: number, y: number, z: number) =>
  [x, y, z].map((v) => Math.round(v * 1e4)).join(',');

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-5, a + ' != ' + b);
for (const tier of [0, 1, 2]) {
  const node = gpu.nodes[gpu.nodes[tier]!.children![0]!]!;
  const attrs = node.extensions!.EXT_mesh_gpu_instancing!.attributes;
  const mesh = merged.nodes[merged.nodes[tier]!.children![0]!]!.mesh!;
  const positions = merged.meshes[mesh]!.primitives[0]!.attributes.POSITION;
  const local = gpu.meshes[node.mesh!]!.primitives[0]!.attributes.POSITION;
  const expected = new Set<string>();
  const actual = new Set<string>();
  for (let i = 0; i < merged.count(positions); i++)
    actual.add(
      pointKey(
        merged.read(positions, i, 0),
        merged.read(positions, i, 1),
        merged.read(positions, i, 2),
      ),
    );
  poses.forEach((p, i) => {
    const c = Math.cos(p.rotationY),
      s = Math.sin(p.rotationY);
    close(gpu.read(attrs.ROTATION!, i, 1), Math.sin(p.rotationY / 2));
    close(gpu.read(attrs.ROTATION!, i, 3), Math.cos(p.rotationY / 2));
    for (const axis of [0, 1, 2]) {
      close(gpu.read(attrs.TRANSLATION, i, axis), p.position[axis]!);
      close(gpu.read(attrs.SCALE!, i, axis), p.scale);
    }
    for (let j = 0; j < gpu.count(local); j++) {
      const x = gpu.read(local, j, 0) * p.scale,
        y = gpu.read(local, j, 1) * p.scale,
        z = gpu.read(local, j, 2) * p.scale;
      expected.add(
        pointKey(
          Math.fround(p.position[0] + x * c + z * s),
          Math.fround(p.position[1] + y),
          Math.fround(p.position[2] + z * c - x * s),
        ),
      );
    }
  });
  assert.equal(actual.size, expected.size);
  for (const point of expected) assert.ok(actual.has(point), point);
}
