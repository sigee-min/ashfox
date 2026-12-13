import { checkPackedLayers } from '../support/layerdecoder';
import { parseGlbJson } from '../support/worldgltf';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { chunkTerrainMesh } from '../program/blockglb';
import { compileTestWorld } from '../support/world';
import { parseWorldSource } from '../../src/project/world';
import assert from 'node:assert/strict';
import { testSurfaceCatalog } from '../support/look';
import {
  buildSurfaceRegistry,
  surfaceOf,
  sourceTable,
} from '../../src/export/targets/gltf/world/surfaceRegistry';
import { aoQuadUv1 } from '../../src/export/targets/gltf/world/worldTerrainAo';
import { packTerrainSurfaceLayerUniforms } from '../../../../packages/library/sdk/three/adapters/v185';
import { packSurfaceAtlas } from '../../src/export/targets/gltf/world/worldAtlas';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';

const trim = surfaceOf(testSurfaceCatalog, 'weathered_stone');
assert.equal(trim.value.texture, 'blocks.block_weathered_stone');
assert.equal(trim.value.flags.architecture, true);
assert.throws(() => surfaceOf(testSurfaceCatalog, 'weathered_ston'), /weathered_stone/);
assert.throws(
  () =>
    surfaceOf(
      { ...testSurfaceCatalog, surfaces: [trim, { ...trim, id: 'Other', file: 'second.ashfox' }] },
      trim.id,
    ),
  /Duplicate tile/,
);
const road = buildSurfaceRegistry(testSurfaceCatalog, ['asphalt_road', 'asphalt_road'], 64);
assert.equal(road.ids.length, 2);
assert.equal(road.metadata.layers[0]!.borderLayer, 1);
assert.deepEqual(
  road.ids,
  buildSurfaceRegistry(testSurfaceCatalog, ['curb_stone', 'asphalt_road'], 64).ids,
);

const surfaces = Array.from({ length: 256 }, (_, i) => ({
  ...trim,
  id: 'Sample' + String(i).padStart(3, '0'),
  value: { ...trim.value, tiles: [] },
}));
const catalog = { id: 'capacity', surfaces };
const names = surfaces.map((record) => record.id);
for (const count of [30, 200, 255]) {
  const ids = names.slice(0, count);
  const registry = buildSurfaceRegistry(catalog, [...ids].reverse(), 64);
  assert.deepEqual(registry.ids, ids);
  assert.equal(registry.metadata.layerCount, count);
  const packed = packTerrainSurfaceLayerUniforms(
    registry.metadata.layers.map((entry, index) => ({ ...entry, borderLayer: index })),
  );
  for (let layer = 0; layer < count; layer++) {
    const uv = aoQuadUv1(1, 1, 1, 1, layer);
    const decoded = Math.round(Math.round(uv[1] * 65535) / 257);
    assert.equal(packed[decoded]!.z, layer);
  }
  if (count === 30) {
    const atlas = packSurfaceAtlas(registry.records, { blocks: { tilePx: 64 } });
    const image = decodePngBytesRgba(atlas.baseColorPng.bytes)!;
    assert.equal(image.width, registry.spec.width);
    assert.equal(image.height, registry.spec.height);
  }
}
assert.throws(() => buildSurfaceRegistry(catalog, names, 64), /256.*Sample000.*Sample255/);
for (const layer of [-1, 65535, 0.5]) assert.throws(() => aoQuadUv1(1, 1, 1, 1, layer), RangeError);

// Identical pixels can have distinct contact, lighting and optical behaviour in each world.
const overrides = {
  ...testSurfaceCatalog,
  surfaces: testSurfaceCatalog.surfaces.map((record) =>
    record.id === trim.id
      ? {
          ...record,
          value: {
            ...record.value,
            emissive: 0.75,
            height: 0,
            metallic: 0.5,
            roughness: 0.75,
            flags: { ...record.value.flags, architecture: false, natural: true, foliage: true },
          },
        }
      : record,
  ),
};
const changed = buildSurfaceRegistry(overrides, [trim.id], 64);
assert.equal(changed.metadata.layers[0]!.surfaceClass, 'foliage');
assert.deepEqual(changed.metadata.emissiveLayers, [
  { layer: 0, role: trim.value.tiles[0], rgb: [1, 1, 1], intensity: 0.75 },
]);
const slot = sourceTable(overrides).index(trim.id);
assert.equal(sourceTable(overrides).flags[slot]!.architecture, false);
assert.equal(sourceTable(overrides).flags[slot]!.natural, true);
assert.equal(sourceTable(testSurfaceCatalog).flags[slot]!.architecture, true);
assert.equal(sourceTable(testSurfaceCatalog).flags[slot]!.natural, false);

assert.ok(changed.metadata.pomDepthM[0]! > 0);
const customAtlas = packSurfaceAtlas(changed.records, { blocks: { tilePx: 64 } });
const ormh = decodePngBytesRgba(customAtlas.metallicRoughnessPng.bytes)!;
const normals = decodePngBytesRgba(customAtlas.normalPng.bytes)!;
for (let p = 0; p < 64 * 64 * 4; p += 4) {
  assert.equal(ormh.rgba[p + 1], 191);
  assert.equal(ormh.rgba[p + 2], 128);
  assert.equal(ormh.rgba[p + 3], 0);
  assert.deepEqual([...normals.rgba.subarray(p, p + 3)], [128, 128, 255]);
}

// More records than the byte channel can hold are in scope. Only visible
// surfaces count, including separate declarations using the same pixels.
const base = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world capacity {
  terrain { size = 64u; chunk_size = 32u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 32; elevation = 4; climate = temperate; blend = 0; }
}`,
    'capacity.ashfox',
  ),
);
const chunkWithSurfaces = (count: number) =>
  buildWorldChunkArtifact(
    {
      ...base,
      surfaces: [...base.surfaces, ...surfaces],
      civilBlocks: names.slice(0, count).map((tile, i) => ({
        x: 2 + (i % 20),
        z: 2 + Math.floor(i / 20),
        y: 24,
        shape: 'full',
        kind: 'plaza',
        tile,
        facing: 0,
      })),
    },
    1,
    1,
  );
const terrainCount = chunkWithSurfaces(0).surfaceIds.length;
for (const target of [30, 200]) {
  const chunk = chunkWithSurfaces(target - terrainCount);
  assert.equal(chunk.surfaceIds.length, target);
  const mesh = chunkTerrainMesh(chunk.glbBytes, 1, 1, 0);
  const glb = parseGlbJson(chunk.glbBytes) as {
    materials: {
      extras?: { ashfoxTerrainArray?: { cols: number; rows: number; layerCount: number } };
    }[];
  };
  const table = glb.materials.map((m) => m.extras?.ashfoxTerrainArray).find(Boolean)!;
  assert.equal(table.layerCount, target);
  checkPackedLayers(mesh.uv1!, target, table.cols, table.rows);
  const seen = new Set<string>();
  for (let i = 1; i < mesh.uv1!.length; i += 2) {
    const layer = Math.round(mesh.uv1![i]! * 255);
    seen.add(chunk.surfaceIds[layer]!);
  }
  for (const name of names.slice(0, target - terrainCount)) assert.ok(seen.has(name), name);
}
assert.throws(() => chunkWithSurfaces(256), /Sample000.*Sample255/);

for (let bits = 0; bits < 8; bits++) {
  const entry = {
    ...changed.metadata.layers[0]!,
    variation: 'offset' as const,
    wet: !(bits & 1),
    snow: !(bits & 2),
    triplanar: !!(bits & 4),
  };
  assert.equal(packTerrainSurfaceLayerUniforms([entry])[0]!.x, 4 | (bits << 3));
}

import { testSurfaces } from '../support/look';
import { heightSampler, bakeSurfaceTexture } from '../../src/textures/surface/kernel';
import { createRecordScope } from '../../src/project/stdlib/records';
import { resolveSurfaces } from '../../src/compiler/surface/surfaces';
import { textureSchemas } from '../../src/project/world/textureSchema';

const kernels = new Set<string>();
for (const { recipe } of testSurfaces) {
  const field = heightSampler(recipe.value);
  if (recipe.schema === 'surface_texture')
    for (const layer of recipe.value.layers) kernels.add(layer.kernel);
  for (let i = 0; i < 128; i++) {
    const t = i / 128;
    for (const edge of [-1 / 256, 0, 1 / 256]) {
      assert.equal(field(edge, t), field(edge + 1, t), recipe.id);
      assert.equal(field(t, edge), field(t, edge + 1), recipe.id);
    }
  }
  const tile = bakeSurfaceTexture(recipe.value, 64);
  assert.deepEqual(tile, bakeSurfaceTexture(recipe.value, 64));
  assert.ok(tile.height.some((h) => h !== tile.height[0]));
}
assert.deepEqual(kernels, new Set(textureSchemas.texture_layer.fields.kernel.type.values));
const sources = new Map([
  [
    'world.ashfox',
    'ashfox 1 module example { import "./textures.ashfox" as textures; export design Custom : surface { texture = textures.basalt; flags = { triplanar = true; }; } }',
  ],
  ['textures.ashfox', textureSchemas.surface_texture.example],
]);
const resolveRecipe = () =>
  resolveSurfaces(createRecordScope(sources.keys(), (file) => sources.get(file)).records);
const basalt = resolveRecipe()[0]!.recipe;
assert.equal(basalt.schema, 'surface_texture');
assert.equal(basalt.value.size, 64);
for (const [input, error] of [
  ['voronoi', 'Expected enum'],
  ['#1d1f24, #2b2e35, ', 'two or more colours'],
] as const) {
  sources.set(
    'textures.ashfox',
    textureSchemas.surface_texture.example.replace(input, input === 'voronoi' ? 'unknown' : ''),
  );
  assert.throws(resolveRecipe, new RegExp(error));
}

// Distinct canopy materials share the regular world layer budget.
const declarations = Array.from({ length: 20 }, (_, i) => {
  const ramp = '#' + (0x123400 + i).toString(16);
  return (
    textureSchemas.leaf_texture.example
      .split('{')
      .slice(1)
      .join('{')
      .slice(0, -1)
      .replace('design crown', 'design crown' + i)
      .replace('#284a1c', ramp)
      .replace('0.34', String(i / 20)) +
    ' export design Foliage' +
    i +
    ' : surface { texture = crown' +
    i +
    '; flags = { foliage = true; }; }'
  );
});
const canopy = 'ashfox 1 module custom {' + declarations.join(' ') + '}';
const leaves = resolveSurfaces(createRecordScope(['leaves.ashfox'], () => canopy).records);
assert.equal(leaves.length, 20);
assert.throws(
  () =>
    resolveSurfaces(createRecordScope(['bad.ashfox'], () => canopy.replace('"dm"', '"d"')).records),
  /square power-of-two/,
);
const forest = buildWorldChunkArtifact(
  {
    ...base,
    surfaces: [...base.surfaces, ...leaves],
    civilBlocks: leaves.map(({ id }, i) => ({
      x: 2 + i,
      z: 2,
      y: 24,
      shape: 'full',
      kind: 'plaza',
      tile: id,
      facing: 0,
    })),
  },
  1,
  1,
);
for (const leaf of leaves) assert.ok(forest.surfaceIds.includes(leaf.id));
const sheet = packSurfaceAtlas(leaves, { blocks: { tilePx: 16 } });
const pixels = decodePngBytesRgba(sheet.baseColorPng.bytes)!;
const grid = buildSurfaceRegistry(
  { id: 'canopy', surfaces: leaves },
  leaves.map((r) => r.id),
  16,
).spec;
const hashes = new Set<string>();
for (let layer = 0; layer < 20; layer++) {
  const bytes = [];
  for (let y = 0; y < 16; y++) {
    const off =
      ((Math.floor(layer / grid.cols) * 16 + y) * pixels.width + (layer % grid.cols) * 16) * 4;
    bytes.push(...pixels.rgba.subarray(off, off + 64));
  }
  hashes.add(Buffer.from(bytes).toString('hex'));
}
assert.equal(hashes.size, 20);
