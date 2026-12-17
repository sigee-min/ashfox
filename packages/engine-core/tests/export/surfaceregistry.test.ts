import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { createHash } from 'node:crypto';
import { checkPackedLayers } from '../support/layerdecoder';
import { parseGlbJson } from '../support/worldgltf';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { chunkTerrainMesh, parseGlb, readAccessor } from '../program/blockglb';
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
import { packSurfaceAtlas } from '../../src/export/targets/gltf/world/worldAtlasCustom';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import { surfaceWorld } from '../support/worldsurfaces';

const archRule = 'export design road_arch : terrain_rule { surface = ground.BridgeArchSurface; }';
const sandRule = 'export design road_sand : terrain_rule { surface = ground.BeachSandSurface; }';
for (const rule of [archRule, sandRule, 'shore = beach_sand;']) {
  assert.throws(
    () =>
      surfaceWorld('invalid', (s) =>
        s.replace(rule, rule.replace(/= [^;]+;/u, '= MissingSurface;')),
      ),
    /MissingSurface/,
  );
}
assert.throws(
  () =>
    surfaceWorld('duplicate', (s) =>
      s.replace('tiles = [arch_duplicate]', 'tiles = [sand_duplicate]'),
    ),
  /Duplicate tile sand_duplicate/,
);
assert.throws(() => surfaceWorld('missing', (s) => s.replace(archRule, '')), /road_arch/);
assert.throws(() => surfaceWorld('duplicate', (s) => s.replace(sandRule, archRule)), /road_arch/);
assert.throws(
  () =>
    surfaceWorld('same', (s) =>
      s.replace(archRule, archRule.replace('BridgeArchSurface', 'BeachSandSurface')),
    ),
  /Ambiguous road core surface/,
);
assert.throws(
  () =>
    surfaceWorld('conditional', (s) =>
      s.replace(sandRule, sandRule.replace('}', 'when = { altitude_max = 22; }; }')),
    ),
  /unconditional road surface/,
);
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
import { testStructureCatalog, testSurfaces } from '../support/look';
import { bakeSurfaceTexture } from '../../src/textures/surface/kernel';
import { surfaceSampler } from '../../src/textures/surface/surfaceField';
import { createRecordScope } from '../../src/project/stdlib/records';
import { resolveSurfaces } from '../../src/compiler/surface/surfaces';
import { textureSchemas } from '../../src/project/world/textureSchema';
const kernels = new Set<string>();
for (const { recipe } of testSurfaces) {
  if (recipe.schema !== 'surface_texture') continue;
  const sample = surfaceSampler(recipe.value);
  const field = (u: number, v: number) => sample(u, v).height;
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
const blocks =
  'stone smooth_stone cobblestone mossy_cobblestone stone_bricks cracked_stone_bricks mossy_stone_bricks chiseled_stone_bricks deepslate_bricks deepslate_tiles bricks terracotta calcite white_terracotta light_gray_wool white_wool white_concrete light_gray_concrete gray_concrete smooth_quartz'.split(
    ' ',
  );
const declarations = Array.from({ length: 20 }, (_, i) => {
  const ramp = '#' + (0x123400 + i).toString(16);
  return (
    textureSchemas.leaf_cluster.example
      .split('{')
      .slice(1)
      .join('{')
      .slice(0, -1)
      .replace('design crown', 'design crown' + i)
      .replace('seed = 11;', `seed = ${11 + i * 7};`)
      .replace('#284a1c', ramp)
      .replace('0.34', String(i / 20)) +
    ' export design Foliage' +
    i +
    ' : surface { texture = crown' +
    i +
    '; leaf_blocks = [' +
    blocks[i] +
    ']; flags = { foliage = true; }; }'
  );
});
const canopy = 'ashfox 1 module custom {' + declarations.join(' ') + '}';
const leaves = resolveSurfaces(createRecordScope(['leaves.ashfox'], () => canopy).records);
assert.equal(leaves.length, 20);
assert.throws(
  () =>
    resolveSurfaces(
      createRecordScope(['bad.ashfox'], () => canopy.replace('shape = lobed;', 'shape = boxy;'))
        .records,
    ),
  /Expected enum/,
);
import { leafBindings } from '../../src/compiler/surface/surfaceLookup';
import { compileWorldTreeVariant } from '../../src/compiler/world/treeVariant';
import { parseStructureSource, compileStructureUnits, buildStructureGlbBytes } from '../../src';
import { evaluateStructure } from '../../src/compiler/structure/compile';
const structureFrom = (body: string) => {
  const file = 'probe.ashfox';
  const unit = parseStructureSource('ashfox 1 structure probe {' + body + '}', file);
  return evaluateStructure(testStructureCatalog, file, new Map([[file, unit]]), () => file);
};
const tree = structureFrom(
  'size = (26b, 9b, 26b); palette {' +
    blocks.map((block, i) => 'b' + i + ' = ' + block + ';').join(' ') +
    '} ' +
    blocks
      .map((_, i) => {
        const x = 2 + (i % 5) * 5,
          z = 2 + Math.floor(i / 5) * 5;
        return `box { from = (${x}b, 6b, ${z}b); to = (${x + 2}b, 8b, ${z + 2}b); block = b${i}; }`;
      })
      .join(' '),
);
const variant = compileWorldTreeVariant('mature', tree.grid, leafBindings(leaves));
assert.equal(variant.palette.length, 20);
const placement = {
  scatterName: 'sample',
  position: [16, 18, 16],
  rotationY: 0,
  scale: 1,
  biome: 'temperate_grass',
} as const;
const canopyWorld = {
  ...base,
  surfaces: [...base.surfaces, ...leaves],
  trees: { english_oak: [variant] },
  scatters: [{ ...placement, asset: 'english_oak' }],
};
const forest = buildWorldChunkArtifact(canopyWorld, 1, 1);
const packedUvs = (chunk: typeof forest, nodeName: string) => {
  const { doc, bin } = parseGlb(chunk.glbBytes);
  const node = doc.nodes.find((n) => n.name === nodeName);
  assert.ok(node?.mesh !== undefined, nodeName);
  const primitive = doc.meshes[node.mesh]!.primitives[0]!;
  return readAccessor(doc, bin, primitive.attributes.TEXCOORD_0!);
};
const packedIds = (uvs: Float64Array, registry: ReturnType<typeof buildSurfaceRegistry>) => {
  const seen = new Set<string>();
  const { cols, rows } = registry.spec;
  for (let i = 0; i < uvs.length; i += 2) {
    const slot = Math.floor(uvs[i]! * cols) + Math.floor(uvs[i + 1]! * rows) * cols;
    seen.add(registry.ids[slot]!);
  }
  return seen;
};
const forestTable = buildSurfaceRegistry(canopyWorld, forest.surfaceIds, 128);
for (const lod of [0, 1, 2]) {
  const uv = packedUvs(forest, 'c_1_1_LOD' + lod + '_leaves');
  assert.deepEqual(packedIds(uv, forestTable), new Set(leaves.map((r) => r.id)));
}
const sheet = packSurfaceAtlas(leaves, { blocks: { tilePx: 128 } });
const pixels = decodePngBytesRgba(sheet.baseColorPng.bytes)!;
const grid = buildSurfaceRegistry(
  { id: 'canopy', surfaces: leaves },
  leaves.map((r) => r.id),
  128,
).spec;
const hashes = new Set<string>();
for (let layer = 0; layer < 20; layer++) {
  const bytes: number[] = [];
  for (let y = 0; y < 128; y++) {
    const off =
      ((Math.floor(layer / grid.cols) * 128 + y) * pixels.width + (layer % grid.cols) * 128) * 4;
    for (let k = 0; k < 128 * 4; k += 16) bytes.push(pixels.rgba[off + k]!);
  }
  hashes.add(Buffer.from(bytes).toString('hex'));
}
assert.equal(hashes.size, 20);

import { SourceFailureError } from '../../src/project/source/failure';
const choiceWorld = (variants: number, tiling: 'local' | 'world') => {
  const custom = {
    ...trim,
    id: 'Unseen',
    value: { ...trim.value, tiles: [], variants, tiling, side: 'Rim' },
  };
  const rim = { ...trim, id: 'Rim', value: { ...trim.value, tiles: [], flip_v: true } };
  return {
    ...base,
    surfaces: [...base.surfaces, custom, rim],
    civilBlocks: Array.from({ length: 64 }, (_, i) => ({
      x: 4 + (i % 8),
      y: 24,
      z: 4 + Math.floor(i / 8),
      shape: 'full' as const,
      kind: 'plaza' as const,
      tile: 'Unseen',
      facing: 0 as const,
    })),
  };
};
const faceUv = (variants: number, tiling: 'local' | 'world') => {
  const product = choiceWorld(variants, tiling);
  const chunk = buildWorldChunkArtifact(product, 1, 1);
  const mesh = chunkTerrainMesh(chunk.glbBytes, 1, 1, 0);
  const ids = new Set<string>();
  const coords = [];
  for (let i = 0; i < mesh.uv1.length; i += 2) {
    const id = chunk.surfaceIds[Math.round(mesh.uv1[i + 1]! * 255)]!;
    if (!id.startsWith('Unseen')) continue;
    ids.add(id);
    coords.push(mesh.uvs[i]!, mesh.uvs[i + 1]!);
  }
  assert.ok(chunk.surfaceIds.includes('Rim'));
  assert.equal(ids.size, variants);
  return { max: Math.max(...coords), registry: buildSurfaceRegistry(product, ids, 16) };
};
assert.ok(faceUv(1, 'world').max > 1);
assert.ok(Math.abs(faceUv(1, 'local').max - 1) < 0.01);
const choices = faceUv(4, 'world').registry;
const image = decodePngBytesRgba(
  packSurfaceAtlas(choices.records, { blocks: { tilePx: 16 } }).baseColorPng.bytes,
)!;
const tiles = new Set<string>();
for (let i = 0; i < 4; i++) {
  const bytes = [];
  for (let y = 0; y < 16; y++) {
    const off = ((Math.floor(i / 2) * 16 + y) * image.width + (i % 2) * 16) * 4;
    bytes.push(...image.rgba.subarray(off, off + 64));
  }
  tiles.add(Buffer.from(bytes).toString('hex'));
}
assert.equal(tiles.size, 4);
sources.set('textures.ashfox', textureSchemas.surface_texture.example);
sources.set(
  'world.ashfox',
  sources.get('world.ashfox')!.replace('texture =', 'side = missing_rim; texture ='),
);
assert.throws(
  resolveRecipe,
  (err) =>
    err instanceof SourceFailureError &&
    err.diagnostics[0]?.code === 'surface.unknown' &&
    err.diagnostics[0].file === 'world.ashfox' &&
    err.message.includes('Custom.side'),
);

// Compare each triangle's base texel in the standalone and scattered GLBs.
{
  const file = 'marker.ashfox';
  const unit = parseStructureSource(
    `ashfox 1 structure marker {
size = (3b, 2b, 2b);
palette { a = stone; b = smooth_stone; }
box { from = (0b, 0b, 0b); to = (0b, 0b, 0b); block = a; }
box { from = (2b, 0b, 0b); to = (2b, 0b, 0b); block = b; }
}`,
    file,
  );
  const marker = compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, unit]]),
    {},
    () => file,
  );
  const world = {
    ...base,
    fixtures: {
      ...base.fixtures,
      marker: { kind: 'marker', half: [1.5, 1] as const, structure: { id: 'marker', heightM: 2 } },
    },
    structures: {
      marker: { id: 'marker', size: marker.grid.size, emissiveAliases: {}, grid: marker.grid },
    },
    scatters: [{ ...placement, asset: 'marker' }],
  };
  const chunk = buildWorldChunkArtifact(world, 1, 1);
  const frozen = [
    exportStructureNbt(marker),
    buildStructureGlbBytes(marker, { includeLods: true }),
    chunk.glbBytes,
  ].map((bytes) => createHash('sha256').update(bytes).digest('hex'));
  // NBT and structure GLB stay bit-identical; scattered chunk reflects direct write-time quantization (#2653).
  assert.deepEqual(frozen, [
    'a1fd6bf1ab9e94f762ddfa83cd76f7812127c99fc730caf825e51541c68b4253',
    '536b2a364c4a351a5ee21d20dfe7a863ab046f9ea5fec15d14d8e2ba3ce12165',
    '78f04da43dca83e85fc4497b59e2efd7976789a2e8e5765dc8634c33b94ddc33',
  ]);
  const registry = buildSurfaceRegistry(world, chunk.surfaceIds, 128);
  const atlas = decodePngBytesRgba(packSurfaceAtlas(registry.records).baseColorPng.bytes)!;

  type Mesh = ReturnType<typeof parseGlb>;
  type Primitive = Mesh['doc']['meshes'][number]['primitives'][number];
  const samples = (glb: Mesh, primitive: Primitive, image: typeof atlas) => {
    const { doc, bin } = glb;
    const uv = readAccessor(doc, bin, primitive.attributes.TEXCOORD_0!);
    const indices = readAccessor(doc, bin, primitive.indices!);
    const colors = [];
    for (let i = 0; i < indices.length; i += 3) {
      const center = (axis: number) =>
        [0, 1, 2].reduce((s, k) => s + uv[indices[i + k]! * 2 + axis]!, 0) / 3;
      const off =
        (Math.floor(center(0) * image.width) + Math.floor(center(1) * image.height) * image.width) *
        4;
      colors.push(Buffer.from(image.rgba.subarray(off, off + 4)).toString('hex'));
    }
    return colors;
  };
  const single = parseGlb(buildStructureGlbBytes(marker, { includeLods: false }));
  const media = single.doc as typeof single.doc & {
    materials: { pbrMetallicRoughness: { baseColorTexture: { index: number } } }[];
    textures: { source: number }[];
    images: { bufferView: number }[];
  };
  const standalone = single.doc.meshes.flatMap((mesh) =>
    mesh.primitives.flatMap((prim) => {
      const texture = media.materials[prim.material!]!.pbrMetallicRoughness.baseColorTexture.index;
      const view = media.bufferViews[media.images[media.textures[texture]!.source]!.bufferView]!;
      const png = new Uint8Array(
        single.bin.buffer,
        single.bin.byteOffset + (view.byteOffset ?? 0),
        view.byteLength,
      );
      return samples(single, prim, decodePngBytesRgba(png)!);
    }),
  );
  const scattered = parseGlb(chunk.glbBytes);
  const node = scattered.doc.nodes.find((n) => n.name === 'c_1_1_LOD0_scatter')!;
  const prim = scattered.doc.meshes[node.mesh!]!.primitives[0]!;
  assert.ok(prim.attributes._SKY_EDGE !== undefined && prim.attributes._LIGHT_ST !== undefined);
  assert.ok(scattered.doc.materials![prim.material!]!.extras?.ashfoxTerrainArray);
  assert.deepEqual(
    packedIds(packedUvs(chunk, 'c_1_1_LOD0_scatter'), registry),
    new Set(['stone', 'smooth_stone'].map((id) => surfaceOf(world, id).id)),
  );
  assert.equal(standalone.length, 24);
  assert.deepEqual(samples(scattered, prim, atlas).sort(), standalone.sort());
}

import { buildPackedStructureAtlases } from '../../src/compiler/structure/mesh/atlasSheet';

// The archive uses two aliases for one surface. The cached atlas must retain both lookups.
for (let pass = 0; pass < 2; pass++) {
  const names = ['arch_chiseled_stone', 'chiseled_stone_bricks'];
  const packed = buildPackedStructureAtlases(
    names.map((tileId) => ({ layer: 'opaque', tileId })),
    testSurfaceCatalog,
  );
  const rect = packed.rects.get('opaque:arch_chiseled_stone');
  assert.ok(rect);
  assert.deepEqual(packed.rects.get('opaque:chiseled_stone_bricks'), rect);
  assert.equal(packed.textures[rect.textureId]!.surfaceTiles!.length, 1);
}
