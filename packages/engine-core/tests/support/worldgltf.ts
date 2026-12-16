import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { GltfMaterial } from '../../src/export/targets/gltf/contract';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';

import { quickWorld } from './worldqa';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
export const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    options?: {
      externalResourceFunction: (uri: string) => Promise<Uint8Array>;
    },
  ) => Promise<{
    issues: {
      numErrors: number;
      numWarnings: number;
      messages: { code: string }[];
    };
  }>;
};

export const parseGlbJson = (glb: Uint8Array) => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  return JSON.parse(
    Buffer.from(glb.buffer, glb.byteOffset + 20, dv.getUint32(12, true)).toString('utf8'),
  );
};

export type Bundle = ReturnType<typeof buildWorldGltfBundle>;

export const validateChunk = async (bundle: Bundle, chunk: Bundle['chunks'][number]) => {
  const files = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
  const rep = await validator.validateBytes(chunk.glbBytes, {
    externalResourceFunction: async (uri) => files.get(`chunks/${uri}`) ?? new Uint8Array(),
  });
  const doc = parseGlbJson(chunk.glbBytes) as {
    images: { name?: string; uri?: string; bufferView?: number }[];
    materials: GltfMaterial[];
    extensionsRequired: string[];
    samplers: {
      magFilter: number;
      minFilter: number;
      wrapS: number;
      wrapT: number;
    }[];
  };
  assert.ok(doc.extensionsRequired.includes('KHR_texture_transform'));
  const terrain = doc.materials.find((material) => material.extras?.ashfoxTerrainArray);
  assert.ok(terrain);
  for (const texture of [
    terrain.pbrMetallicRoughness.baseColorTexture,
    terrain.pbrMetallicRoughness.metallicRoughnessTexture,
  ]) {
    const transform = texture?.extensions?.KHR_texture_transform;
    assert.deepEqual(transform?.scale, [0, 0], 'ordinary glTF viewers must not draw the sheet');
    assert.ok(transform?.offset?.every((value) => value > 0 && value < 1));
  }
  const hasNormalMap = doc.materials.some(
    (m) => m.name === 'world_scatter' || m.name === 'world_leaf_block',
  );
  const expectedUris = bundle.textures
    .map((t) => t.path.replace(/^chunks\//u, ''))
    .filter((uri) => hasNormalMap || uri !== 'textures/terrain_normal.png');
  const n = expectedUris.length;
  assert.deepEqual(
    doc.images.slice(0, n).map((i) => [i.uri, i.bufferView]),
    expectedUris.map((uri) => [uri, undefined]),
  );
  const extra = doc.images.slice(n);
  assert.ok(extra.every((i) => i.name === 'water_ripple_normal' && i.bufferView !== undefined));
  assert.deepEqual(doc.samplers, [
    { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9728, minFilter: 9986, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9728, minFilter: 9986, wrapS: 33071, wrapT: 33071 },
    ...(extra.length > 0 ? [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }] : []),
  ]);
  const codes = rep.issues.messages.map((m) => m.code);
  assert.ok(!codes.includes('IO_ERROR') && !codes.includes('IMAGE_NPOT_DIMENSIONS'), `${codes}`);
  return rep;
};

export const sha256 = (d: Uint8Array | string) =>
  crypto.createHash('sha256').update(d).digest('hex');

export const assertPineScatter = (size: number) => {
  const wideProd = quickWorld(
    'wide_hills',
    `import "../structures/trees/scots_pine.ashfox" as scots_pine; terrain { size = ${size}u; chunk_size = 128u; streaming = true; seed = 19; }
  region hills { landform = alpine_valley; at = (0, 0); radius = ${(size * 220) / 512}; elevation = 84; climate = temperate; }
  scatter pines { asset = scots_pine; biome = [temperate_forest, temperate_grass, alpine_rock]; density = 0.25; min_spacing = 12; avoid = [settlements, water, cliffs]; }`,
  );
  assert.ok(wideProd.scatters.length >= 20, 'wide world should place scatter props');
  for (const inst of wideProd.scatters) {
    const colY = sampleVoxelColumnElevation(
      wideProd.heightfield.heights,
      wideProd.heightfield.gridSize,
      wideProd.heightfield.size,
      wideProd.heightfield.chunkSize,
      inst.position[0],
      inst.position[2],
    );
    assert.equal(inst.position[1], colY, 'scatter must sit exactly on LOD0 voxel column elevation');
  }
  const wideBundle = buildWorldGltfBundle(wideProd);
  const scatterChunk = wideBundle.chunks.find((c) => c.meta.scatterCount >= 4);
  assert.ok(scatterChunk, 'expected chunk with multiple scatter instances');
  const glb = scatterChunk.glbBytes;
  const chunkJson = parseGlbJson(glb) as {
    meshes: { name?: string; primitives: { attributes: { NORMAL?: number } }[] }[];
    nodes: { name?: string; children?: number[] }[];
  };
  const lod0Leaves = chunkJson.meshes.find((m) => m.name?.endsWith('_lod0_leaves'));
  assert.ok(lod0Leaves, 'chunk emits bounded LOD0 voxel leaf-block mesh for pine trees');
  assert.equal(lod0Leaves.primitives.length, 1, 'leaf blocks coalesce into 1 draw call');
  const leafNode = chunkJson.nodes.some((n) => Boolean(n.name?.endsWith('_LOD0_leaves')));
  assert.ok(leafNode, 'LOD0 voxel leaf-block node present');
  assert.equal(
    chunkJson.meshes.some(
      (m) => m.name?.endsWith('_lod0_scatter') || Boolean(m.name?.startsWith('scatter_')),
    ),
    false,
    'block-stamped pine trees must not emit legacy scatter meshes',
  );
};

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
