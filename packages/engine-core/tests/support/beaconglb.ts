import assert from 'node:assert/strict';
import { applyNodeTransform, decodePrimitive, parseGlb } from '../program/blockglb';
import { listUndrawnAssets } from '../../src/export/targets/gltf/world/worldScatterBatch';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';

const assertInstancedBeacons = (world: WorldProduct): void => {
  const { doc } = parseGlb(buildWorldChunkArtifact(world, 0, 0).glbBytes);
  const expected = 1 + world.scatters.filter((s) => s.scatterName === 'lights').length;
  for (const tier of [0, 1, 2]) {
    const parent = doc.nodes.find((n) => n.name === `c_0_0_LOD${tier}`);
    const node = parent?.children
      ?.map((i) => doc.nodes[i])
      .find((n) => n?.extensions?.EXT_mesh_gpu_instancing);
    const attributes = node?.extensions?.EXT_mesh_gpu_instancing?.attributes;
    assert.ok(attributes && node && node.mesh !== undefined);
    assert.equal(doc.accessors[attributes.TRANSLATION]?.count, expected);
    const primitive = doc.meshes[node.mesh]!.primitives[0]!;
    assert.ok(doc.accessors[primitive.attributes.POSITION!]!.count > 0);
  }
};

export const assertBeaconGeometry = (world: WorldProduct): void => {
  const poi = world.pois[1]!;
  const scatter = world.scatters.find(
    (s) => s.scatterName === 'lights' && s.rotationY !== 0 && Math.abs(s.scale - 1) > 0.01,
  );
  assert.ok(scatter);
  assert.deepEqual(listUndrawnAssets(world), []);
  assertInstancedBeacons(world);
  // Keep two placements so their actual transformed vertices share the merged LOD0 draw.
  const chunk = buildWorldChunkArtifact({ ...world, scatters: [scatter] }, 0, 0);
  const { doc, bin } = parseGlb(chunk.glbBytes);
  const tier = doc.nodes.find((n) => n.name === 'c_0_0_LOD0');
  assert.ok(tier);
  const node = tier.children
    ?.map((i) => doc.nodes[i])
    .find((n) => n?.name?.endsWith('_LOD0_scatter'));
  assert.ok(node);
  const { positions, indices } = decodePrimitive(doc, bin, node, 0);
  applyNodeTransform(positions, tier);
  for (const {
    position: [x, y, z],
    rotationY,
    scale,
  } of [scatter, { ...poi, rotationY: (poi.facingDeg * Math.PI) / 180 }]) {
    const [c, s] = [Math.cos(rotationY), Math.sin(rotationY)];
    const corner = (u: number, v: number, w: number) =>
      indices.some(
        (i) =>
          Math.hypot(
            positions[3 * i]! - x - scale * (u * c + w * s),
            positions[3 * i + 1]! - y - scale * v,
            positions[3 * i + 2]! - z - scale * (w * c - u * s),
          ) < 0.001,
      );
    // The narrow foot occupies only the back half. The top extends forward by one block.
    for (const side of [-0.5, 0.5]) {
      assert.ok(corner(side, 0, -1));
      assert.ok(corner(side, 0, 0));
      assert.ok(corner(side, 5, 1));
      assert.ok(!corner(side, 0, 1));
    }
  }
};
