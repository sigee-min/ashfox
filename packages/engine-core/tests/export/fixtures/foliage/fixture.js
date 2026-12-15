'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { decodePngBytesRgba } = require('../../../../src');
const { parseGlb } = require('../../../program/blockglb');
const { TERRAIN_TILE_PX } = require('../../../../src/export/targets/gltf/world/worldAtlasSpec');
const { FLORA_CELL_STRIDE_PX } = require('../../../../src/project/directory/worldFlora');
const { buildWorldGltfBundle } = require('../../../../src/export/targets/gltf/world/worldGltf');
const { parseWorldSource } = require('../../../../src/project/world');
const { compileTestWorld } = require('../../../support/world');
const {
  checkWorldChunkByteBudget,
  checkWorldQuantAndDraws,
} = require('../../../../src/audit/world/chunkPerf');

const source = `ashfox 1
world foliage_probe {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain { size = 64u; chunk_size = 64u; seed = 17; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
  scatter oaks { asset = english_oak; biome = any; density = 0.25; min_spacing = 8; avoid = [settlements]; }
}`;

function atlas(bundle, name, id, stride) {
  const chunk = bundle.chunks[0];
  const { doc } = parseGlb(chunk.glbBytes);
  const index = doc.materials.findIndex((m) => m.name === name);
  assert.ok(
    index >= 0 &&
      doc.nodes.some((node) => doc.meshes[node.mesh]?.primitives.some((p) => p.material === index)),
    name,
  );
  const material = doc.materials[index];
  assert.equal(material.alphaMode, 'MASK');
  assert.equal(material.alphaCutoff, 0.5);
  const texture = doc.textures[material.pbrMetallicRoughness.baseColorTexture.index];
  assert.deepEqual(doc.samplers[texture.sampler], {
    magFilter: 9728,
    minFilter: 9986,
    wrapS: 33071,
    wrapT: 33071,
  });
  const uri = doc.images[texture.source].uri;
  assert.equal(uri, 'textures/' + id + '_base.png');
  const file = path.posix.join(path.posix.dirname(chunk.glbPath), uri);
  const image = decodePngBytesRgba(bundle.textures.find((t) => t.path === file).bytes);
  assert.equal(image.width, image.height);
  // Every texel footprint must lie in a single slot on both axes, including
  // the last populated slot next to unused atlas space.
  for (let level = 0; level <= 4; level++) {
    const span = 2 ** level;
    assert.equal(image.width % span, 0);
    for (let x = 0; x < image.width; x += span) {
      assert.equal(
        Math.floor(x / stride),
        Math.floor((x + span - 1) / stride),
        name + ' mip ' + level,
      );
    }
  }
  return image.rgba;
}

module.exports = function fixture() {
  const world = compileTestWorld(parseWorldSource(source, 'foliage.ashfox'));
  const bundle = buildWorldGltfBundle(world);
  for (const { gate } of [checkWorldChunkByteBudget(bundle), checkWorldQuantAndDraws(bundle)])
    assert.ok(gate.passed, gate.message);
  assert.ok(world.scatters.length > 1, 'measure a planted grove');
  const chunk = bundle.chunks[0];
  assert.equal(chunk.glbPath, 'chunks/c_0_0.glb');
  const files = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
  files.set('foliage.world.json', bundle.manifestJson);
  files.set(chunk.glbPath, chunk.glbBytes);
  files.set(chunk.heightBinPath, chunk.heightBinBytes);
  files.set(chunk.navBinPath, chunk.navBinBytes);
  files.set('flora.rgba', atlas(bundle, 'world_flora_mask', 'flora', FLORA_CELL_STRIDE_PX));
  files.set('leaf.rgba', atlas(bundle, 'world_leaf_block', 'terrain', TERRAIN_TILE_PX));
  return { bundle, files };
};
