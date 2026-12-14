import { testSurfaceCatalog } from '../support/look';
import { testStructureCatalog } from '../support/look';
import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import { buildStructureGlbBytes, compileStructureUnits, parseStructureSource } from '../../src';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import { resolveStructureLayerMaterial } from '../../src/compiler/structure/layerMaterial';
import type { StructureBakedBatch } from '../../src/compiler/structure/contract';
import type { TextureAsset } from '../../src/model/texture';
import { PBR_OCCLUSION_STRENGTH } from '../../src/model';
import { packStructureBatches } from '../../src/compiler/structure/mesh/atlas';
import {
  buildPackedStructureAtlases,
  structureTileTextureId,
} from '../../src/compiler/structure/mesh/atlasLayers';
import { createBatchDraft } from '../../src/compiler/structure/mesh/batch';
import { collectLayerSources } from '../../src/export/targets/gltf/structure/atlasSlice';
import { collapseStructureBatches } from '../../src/export/targets/gltf/structure/structureAtlas';
import {
  readGltfTextureFilter,
  resolveAssetTextureFilter,
  resolvePackedAtlasFilter,
} from '../../src/model/textureFilter';
import type { GltfMaterial, GltfSampler } from '../../src/export/targets/gltf/contract';

import { buildLod1BaseMatMap, resolveLodMaterial } from '../../src/export/targets/gltf/lod/lodMat';
import { ensureGltfSampler } from '../../src/export/targets/gltf/material/atlasPack';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import {
  createMaterialRegistry,
  getLayerMaterialIndex,
} from '../../src/export/targets/gltf/structure/structureMat';
const LAYERS: readonly StructureBakedBatch['layer'][] = [
  'opaque',
  'cutout',
  'emissive',
  'translucent',
];
const makeTexture = (id: string, overrides: Partial<TextureAsset> = {}): TextureAsset => ({
  id,
  name: id,
  width: 4,
  height: 4,
  source: {
    bucket: 'inline',
    key: `${id}.png`,
    contentType: 'image/png',
    contentHash: `sha256:${id}`,
  },
  visible: true,
  sampling: 'nearest',
  colorSpace: 'srgb',
  renderMode: 'default',
  renderSides: 'auto',
  raster: { background: '#808080', backgroundAlpha: 255, canvasDetails: [] },
  ...overrides,
});
const TEXTURES = [
  makeTexture('plain'),
  makeTexture('double', { renderSides: 'double' }),
  makeTexture('glow', { renderMode: 'emissive' }),
  makeTexture('beam', { renderMode: 'additive' }),
  makeTexture('glass', { pbr: { roughness: 0.2, metallic: 0.1 } }),
];
/** Material payload with texture indices erased, so tiers can be compared by policy alone. */
const policyView = (mat: GltfMaterial): unknown =>
  JSON.parse(JSON.stringify(mat), (key, value) => (key === 'index' ? 0 : value));
const lodState = (
  textures: { sampler: number; source: number; name: string }[],
  materials: GltfMaterial[],
) => ({
  textures,
  images: [],
  samplers: [],
  materials,
  bvOff: 0,
  writer: new GltfBinaryWriter(),
  usesTextureTransform: false,
});
// 1. LOD0 (structure registry) and LOD1 (lodMat) serialize the same descriptor per layer.
for (const tex of TEXTURES) {
  for (const layer of LAYERS) {
    const reg = createMaterialRegistry(new Map([[tex.id, 0]]), new Map());
    const lod0 = reg.materials[getLayerMaterialIndex(reg, tex, layer)]!;
    const st = lodState([], []);
    const lod1 = st.materials[resolveLodMaterial(st, tex, layer, new Map())!]!;
    assert.deepEqual(policyView(lod1), policyView(lod0), `${tex.id}/${layer} LOD0 vs LOD1`);
    // 2. The descriptor is what both tiers serialize.
    const policy = resolveStructureLayerMaterial(layer, tex);
    assert.equal(lod0.alphaMode ?? 'OPAQUE', policy.alphaMode, `${tex.id}/${layer} alphaMode`);
    assert.equal(lod0.alphaCutoff, policy.alphaCutoff, `${tex.id}/${layer} alphaCutoff`);
    assert.equal(
      lod0.pbrMetallicRoughness.baseColorFactor?.[3] ?? 1,
      policy.opacity,
      `${tex.id}/${layer} opacity`,
    );
    assert.equal(lod0.doubleSided ?? false, policy.doubleSided, `${tex.id}/${layer} sides`);
    assert.equal(
      lod0.extensions?.KHR_materials_unlit !== undefined,
      policy.unlit,
      `${tex.id}/${layer} unlit`,
    );
    assert.deepEqual(lod0.emissiveFactor, policy.emissiveFactor && [...policy.emissiveFactor]);
    assert.equal(lod0.extras?.ashfoxBlendMode, policy.blendMode, `${tex.id}/${layer} blend`);
  }
}
// 3. Translucent layers keep their alpha factor on every tier; masked layers keep the cutoff.
const glass = resolveStructureLayerMaterial('translucent', TEXTURES[0]!);
assert.equal(glass.alphaMode, 'BLEND');
assert.equal(glass.opacity, 0.45);
assert.equal(resolveStructureLayerMaterial('emissive', TEXTURES[1]!).alphaMode, 'MASK');
// 4. Samplers carry mipmapped minification except for binary cutouts.
const samplers: GltfSampler[] = [];
const nearest = ensureGltfSampler(samplers, resolveAssetTextureFilter(TEXTURES[0]!));
assert.deepEqual(samplers[nearest], {
  magFilter: 9728,
  minFilter: 9984,
  wrapS: 10497,
  wrapT: 10497,
});
const linear = ensureGltfSampler(
  samplers,
  resolveAssetTextureFilter(makeTexture('lin', { sampling: 'linear' })),
);
assert.deepEqual(samplers[linear], {
  magFilter: 9729,
  minFilter: 9987,
  wrapS: 10497,
  wrapT: 10497,
});
const cutout = makeTexture('cut', {
  raster: { background: '#000000', backgroundAlpha: 0, canvasDetails: [] },
});
const cut = ensureGltfSampler(samplers, resolveAssetTextureFilter(cutout));
assert.deepEqual(samplers[cut], { magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 });
assert.equal(ensureGltfSampler(samplers, resolveAssetTextureFilter(TEXTURES[1]!)), nearest);
// 5. Packed atlases stay single-level until their 2px gutters are mip-safe (no 9984/9987).
const MIP = new Set([9984, 9987]);
const packed = buildPackedStructureAtlases(
  [
    { layer: 'opaque', tileId: 'stone_bricks' },
    { layer: 'opaque', tileId: 'oak_planks' },
    { layer: 'emissive', tileId: 'glowstone' },
    { layer: 'cutout', tileId: 'leaves' },
  ],
  testSurfaceCatalog,
);
assert.ok(Object.keys(packed.textures).length >= 2);
for (const tex of Object.values(packed.textures)) {
  assert.equal(tex.packedAtlas, true, `${tex.id} is a packed atlas`);
  assert.ok(
    !MIP.has(resolveAssetTextureFilter(tex).minFilter),
    `${tex.id} sampler is single-level`,
  );
}
assert.ok(!MIP.has(resolveAssetTextureFilter(makeTexture('pk', { packedAtlas: true })).minFilter));
assert.deepEqual(resolvePackedAtlasFilter('nearest'), { magFilter: 9728, minFilter: 9728 });
assert.deepEqual(resolvePackedAtlasFilter('linear'), { magFilter: 9729, minFilter: 9729 });
// 6. glTF samplers read back through the same authority; mixed or unknown codes are rejected.
assert.deepEqual(readGltfTextureFilter(9728, 9984), { magFilter: 9728, minFilter: 9984 });
assert.deepEqual(readGltfTextureFilter(undefined, undefined), { magFilter: 9729, minFilter: 9729 });
assert.deepEqual(readGltfTextureFilter(9729, 9987), { magFilter: 9729, minFilter: 9987 });
assert.equal(readGltfTextureFilter(9728, 9987), null);
assert.equal(readGltfTextureFilter(9729, 9985), null);
// 7. LOD1 reuse: an opaque batch never picks up the BLEND material LOD0 made for the same
// texture on the translucent layer.
{
  const tex = TEXTURES[0]!;
  const reg = createMaterialRegistry(new Map([[tex.id, 0]]), new Map());
  const blendIdx = getLayerMaterialIndex(reg, tex, 'translucent');
  const opaqueIdx = getLayerMaterialIndex(reg, tex, 'opaque');
  assert.equal(reg.materials[blendIdx]!.alphaMode, 'BLEND');
  const st = lodState([{ sampler: 0, source: 0, name: tex.name }], [...reg.materials]);
  const mats = buildLod1BaseMatMap(st.materials);
  const lod1 = resolveLodMaterial(st, tex, 'opaque', mats)!;
  assert.equal(lod1, opaqueIdx, 'opaque LOD1 reuses the opaque LOD0 material');
  assert.notEqual(st.materials[lod1]!.alphaMode, 'BLEND');
  assert.equal(resolveLodMaterial(st, tex, 'translucent', mats), blendIdx);
  assert.equal(st.materials.length, 2, 'no duplicate materials for reused tiers');
}
// 8. An atlas ORM texture (contact AO in R) ships the same way on every tier: it replaces the
// scalar factors and is the occlusion map at PBR_OCCLUSION_STRENGTH. The render-core preview
// asserts the matching projection (apps/cli tests/integration/structmat.test.ts).
{
  const px = { width: 1, height: 1, rgba: publishReadonly(new Uint8Array([255, 255, 255, 255])) };
  const tex = makeTexture('orm', {
    pbr: {
      roughness: 0.7,
      metallic: 0,
      baseColor: px,
      metallicRoughness: px,
      normal: px,
    },
  });
  for (const layer of LAYERS) {
    const reg = createMaterialRegistry(
      new Map([[tex.id, 0]]),
      new Map([[tex.id, 1]]),
      new Map([[tex.id, 2]]),
    );
    const lod0 = reg.materials[getLayerMaterialIndex(reg, tex, layer)]!;
    const st = lodState([], []);
    const lod1 = st.materials[resolveLodMaterial(st, tex, layer, new Map())!]!;
    for (const [tier, mat] of [
      ['LOD0', lod0],
      ['LOD1', lod1],
    ] as const) {
      const label = `${tier} ${layer}`;
      assert.ok(mat.pbrMetallicRoughness.metallicRoughnessTexture, `${label} ORM`);
      assert.equal(mat.pbrMetallicRoughness.roughnessFactor, 1, `${label} roughness factor`);
      assert.equal(mat.pbrMetallicRoughness.metallicFactor, 1, `${label} metallic factor`);
      assert.equal(mat.occlusionTexture?.strength, PBR_OCCLUSION_STRENGTH, `${label} occlusion`);
      assert.equal(
        mat.occlusionTexture?.index,
        mat.pbrMetallicRoughness.metallicRoughnessTexture?.index,
        `${label} occlusion reads ORM.R`,
      );
      const unlit = resolveStructureLayerMaterial(layer, tex).unlit;
      assert.equal(mat.normalTexture === undefined, unlit, `${label} normal map`);
      assert.equal(mat.extras?.ashfoxHeight, undefined, `${label} packs height in ORMH.A`);
    }
  }
}

// 9. pomDepthM travels through the shared material serializer across LOD0/LOD1 and GLB export
//    (including the second atlas packing pass for mixed-depth opaque slices).
{
  const mkOrmhTex = (id: string, pomDepthM: number, alpha: number) => {
    const base = { width: 4, height: 4, rgba: publishReadonly(new Uint8Array(64).fill(200)) };
    const mr = { width: 4, height: 4, rgba: new Uint8Array(64) };
    for (let i = 0; i < 16; i++) mr.rgba.set([255, 180, 0, alpha], i * 4);
    return makeTexture(id, {
      pbr: {
        roughness: 0.7,
        metallic: 0,
        pomDepthM,
        baseColor: base,
        metallicRoughness: { ...mr, rgba: publishReadonly(mr.rgba) },
      },
    });
  };
  const deepTex = mkOrmhTex('deep_stone', 0.04, 200);
  const shallowTex = mkOrmhTex('shallow_wood', 0.02, 200);
  const reg = createMaterialRegistry(
    new Map([
      [deepTex.id, 0],
      [shallowTex.id, 0],
    ]),
    new Map([
      [deepTex.id, 1],
      [shallowTex.id, 1],
    ]),
  );
  const deepIdx = getLayerMaterialIndex(reg, deepTex, 'opaque');
  const st = lodState(
    [
      { sampler: 0, source: 0, name: deepTex.name },
      { sampler: 0, source: 1, name: `${deepTex.name}_mr` },
    ],
    [...reg.materials],
  );
  const mats = buildLod1BaseMatMap(st.materials);
  const reused = resolveLodMaterial(st, deepTex, 'opaque', mats)!;
  assert.equal(reused, deepIdx, 'LOD1 deduplicates against LOD0 when pomDepthM matches');
  assert.equal(st.materials[reused]!.extras?.pomDepthM, 0.04);
  const altDepth = {
    ...deepTex,
    pbr: { ...deepTex.pbr!, pomDepthM: 0.02 },
  };
  const separate = resolveLodMaterial(st, altDepth, 'opaque', mats)!;
  assert.notEqual(separate, deepIdx, 'LOD1 does not deduplicate when pomDepthM differs');
  assert.equal(st.materials[separate]!.extras?.pomDepthM, 0.02);

  const baseSrc = `ashfox 1
structure pom_lod_box {
  size = (5b, 4b, 5b);
  palette { b = "minecraft:bricks"; w = "minecraft:oak_planks"; }
  box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = b; }
  box { from = (1b, 1b, 1b); to = (3b, 3b, 3b); block = w; }
}`;
  const compiled = compileStructureUnits(
    testStructureCatalog,
    'pom_lod_box.ashfox',
    new Map([['pom_lod_box.ashfox', parseStructureSource(baseSrc, 'pom_lod_box.ashfox')]]),
    {},
    (_o, spec) => spec,
  );
  const quad = (textureId: string, x0: number) => ({
    layer: 'opaque' as const,
    textureId,
    pomBounds: Array(4).fill([0, 0, 1, 1]).flat(),
    positions: [x0, 0, 0, x0 + 1, 0, 0, x0 + 1, 1, 0, x0, 1, 0],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1],
    colors: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    indices: [0, 1, 2, 0, 2, 3],
  });
  // The two faces deliberately share an image. Their emission must still differ.
  const sharedLayer = collapseStructureBatches(
    [quad('plain', 0), { ...quad('plain', 1), layer: 'emissive' }],
    { plain: TEXTURES[0]! },
    [],
    'shared',
    undefined,
    true,
  );
  assert.equal(sharedLayer.batches.length, 1);
  const combined = sharedLayer.batches[0]!;
  const atlas = sharedLayer.preEncoded.get(combined.textureId)!;
  const emission = decodePngBytesRgba(atlas.emissionPng!)!;
  const base = decodePngBytesRgba(atlas.basePng)!;
  for (const start of [0, 8]) {
    const uv = combined.uvs;
    const x = Math.floor(((uv[start]! + uv[start + 4]!) * base.width) / 2);
    const y = Math.floor(((uv[start + 1]! + uv[start + 5]!) * base.height) / 2);
    const index = 4 * (x + y * base.width);
    assert.equal(base.rgba[index], 128);
    assert.equal(emission.rgba[index], start === 0 ? 0 : 128);
  }
  const mixedTextures = { [deepTex.id]: deepTex, [shallowTex.id]: shallowTex };
  const mixedBatches = [quad(deepTex.id, 0), quad(shallowTex.id, 2)];
  const product = {
    ...compiled,
    bakedMesh: { ...compiled.bakedMesh, batches: mixedBatches, textures: mixedTextures },
    lodLevels: {
      ...compiled.lodLevels!,
      lod1: { ...compiled.lodLevels!.lod1, batches: mixedBatches, textures: mixedTextures },
    },
  };
  const glb = buildStructureGlbBytes(product);
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = view.getUint32(12, true);
  const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as {
    meshes: Array<{ name?: string; primitives: Array<{ material?: number }> }>;
    materials: Array<{
      extras?: { pomDepthM?: number };
      pbrMetallicRoughness?: { metallicRoughnessTexture?: { index: number } };
    }>;
    textures: Array<{ source?: number }>;
    images: Array<{ bufferView?: number }>;
    bufferViews: Array<{ byteOffset?: number; byteLength: number }>;
  };
  const binStart = 12 + 8 + jsonLen + 8;
  const checkTier = (mesh: (typeof doc.meshes)[number] | undefined, label: string) => {
    assert.ok(mesh, `${label} mesh present`);
    const mat = doc.materials[mesh!.primitives[0]!.material!]!;
    assert.equal(mat.extras?.pomDepthM, 0.04, `${label} carries packed max pomDepthM`);
    const mrIdx = mat.pbrMetallicRoughness?.metallicRoughnessTexture?.index!;
    const bv = doc.bufferViews[doc.images[doc.textures[mrIdx]!.source!]!.bufferView!]!;
    const png = glb.subarray(
      binStart + (bv.byteOffset ?? 0),
      binStart + (bv.byteOffset ?? 0) + bv.byteLength,
    );
    const decoded = decodePngBytesRgba(png);
    assert.ok(decoded, `${label} ORMH PNG decodes`);
    const alphas = new Set<number>();
    for (let i = 3; i < decoded!.rgba.length; i += 4) alphas.add(decoded!.rgba[i]!);
    const metres = [...alphas].map((a) => (a * mat.extras!.pomDepthM!) / 255);
    assert.ok(
      metres.some((m) => Math.abs(m - (0.04 * 200) / 255) <= 0.04 / 255 + 1e-6),
      `${label} preserves deep slice metre height`,
    );
    assert.ok(
      metres.some((m) => Math.abs(m - (0.02 * 200) / 255) <= 0.04 / 255 + 1e-6),
      `${label} preserves shallow slice metre height`,
    );
  };
  const lod0Mesh = doc.meshes.find(
    (m) => m.name !== `${product.id}_lod1` && m.primitives.length > 0,
  );
  const lod1Mesh = doc.meshes.find((m) => m.name === `${product.id}_lod1`);
  checkTier(lod0Mesh, 'LOD0');
  checkTier(lod1Mesh, 'LOD1');

  // 6. Direct demoted-quad streaming in compile atlas packing and glTF collapse.
  const pushTestQuad = (
    draft: ReturnType<typeof createBatchDraft>,
    x0: number,
    mw: number,
    mh: number,
    flip = false,
  ): void => {
    const base = draft.positions.length / 3;
    draft.positions.pushArray([x0, 0, 0, x0 + mw, 0, 0, x0 + mw, mh, 0, x0, mh, 0]);
    draft.normals.pushArray([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    draft.colors.pushArray([0.2, 0.4, 0.6, 0.8, 0.4, 0.6, 0.8, 1, 0.6, 0.2, 1, 0.6]);
    draft.uvs.pushArray([0, mh, mw, mh, mw, 0, 0, 0]);
    draft.indices.pushQuadIndices(base, flip);
  };
  const fullBatches = new Map<string, ReturnType<typeof createBatchDraft>>();
  const nonRepBatches = new Map<string, ReturnType<typeof createBatchDraft>>();
  const repeatingKeys = new Set<string>();
  const addFull = (
    layer: StructureBakedBatch['layer'],
    tileId: string,
    x0: number,
    mw: number,
    mh: number,
    flip = false,
  ) => {
    const texId = structureTileTextureId(layer, tileId);
    const key = `${layer}:${texId}`;
    const draft = createBatchDraft(layer, tileId, texId);
    pushTestQuad(draft, x0, mw, mh, flip);
    fullBatches.set(key, draft);
    repeatingKeys.add(key);
  };
  addFull('opaque', 'stone_bricks', 0, 2, 3, true); // savings 5 -> demoted
  addFull('opaque', 'oak_planks', 10, 2, 1); // savings 1 -> demoted
  addFull('opaque', 'cobblestone', 20, 4, 4); // savings 15 -> promoted
  addFull('translucent', 'glass', 30, 2, 1); // translucent -> activeSpecial
  const nrTex = structureTileTextureId('opaque', 'stone_bricks');
  const nrDraft = createBatchDraft('opaque', 'stone_bricks', nrTex);
  pushTestQuad(nrDraft, 50, 1, 1);
  nonRepBatches.set(`opaque:${nrTex}`, nrDraft);

  const packedA = packStructureBatches(
    fullBatches,
    repeatingKeys,
    nonRepBatches,
    compiled.grid,
    testSurfaceCatalog,
  );
  const packedB = packStructureBatches(
    fullBatches,
    repeatingKeys,
    nonRepBatches,
    compiled.grid,
    testSurfaceCatalog,
  );
  assert.deepEqual(packedA.batches, packedB.batches);
  assert.equal(nonRepBatches.size, 1, 'demoted opaque batches do not materialize in nonRepBatches');
  assert.equal(nrDraft.indices.length, 6, 'pre-existing non-rep draft is not mutated by demotion');
  assert.deepEqual(
    packedA.batches.map((b) => `${b.layer}:${b.textureId}`),
    [
      'opaque:struct_atlas_opaque',
      'opaque:struct_opaque_cobblestone',
      'translucent:struct_translucent_glass',
    ],
  );
  const atlasBatch = packedA.batches[0]!;
  assert.equal(atlasBatch.indices.length, 9 * 6);
  assert.equal(atlasBatch.positions[0], 10);
  assert.equal(atlasBatch.positions[2 * 4 * 3], 50);
  assert.equal(atlasBatch.positions[3 * 4 * 3], 0);
  assert.equal(atlasBatch.indices[3 * 6], 3 * 4 + 1);
  const glassBatch = packedA.batches[2]!;
  assert.equal(glassBatch.indices.length, 12);
  assert.ok(packedA.textures.struct_translucent_glass);
  assert.ok(glassBatch.uvs.every((v) => v >= 0 && v <= 1));

  const texA = makeTexture('tile_a');
  const texB = makeTexture('tile_b');
  const nz4 = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const one4 = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
  const repBatch: StructureBakedBatch = Object.freeze({
    layer: 'opaque',
    pomBounds: [],
    textureId: texA.id,
    positions: Object.freeze([
      0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0, 4, 0, 0, 5, 0, 0, 5, 1, 0, 4, 1, 0,
    ]),
    normals: Object.freeze([...nz4, ...nz4]),
    uvs: Object.freeze([0, 2, 2, 2, 2, 0, 0, 0, 1, 2, 2, 2, 2, 1, 1, 1]),
    colors: Object.freeze([1, 0.5, 0, 0.5, 1, 0, 0.5, 0.5, 1, 1, 1, 1, ...one4]),
    indices: Object.freeze([1, 2, 3, 1, 3, 0, 4, 5, 6, 4, 6, 7]),
  });
  const unitBatch: StructureBakedBatch = Object.freeze({
    layer: 'opaque',
    pomBounds: [],
    textureId: texB.id,
    positions: Object.freeze([8, 0, 0, 9, 0, 0, 9, 1, 0, 8, 1, 0]),
    normals: Object.freeze([...nz4]),
    uvs: Object.freeze([0, 1, 1, 1, 1, 0, 0, 0]),
    colors: Object.freeze([...one4]),
    indices: Object.freeze([0, 1, 2, 0, 2, 3]),
  });
  const texMap = { [texA.id]: texA, [texB.id]: texB };
  const sources = collectLayerSources([repBatch, unitBatch], [], texMap);
  assert.equal(sources[0]!.positions, repBatch.positions);
  assert.equal(sources[0]!.needsDemote, true);
  assert.equal(sources[1]!.needsDemote, undefined);
  const collapsed = collapseStructureBatches([repBatch, unitBatch], texMap, [], 'demote_test');
  assert.equal(collapsed.batches.length, 1);
  const merged = collapsed.batches[0]!;
  assert.equal(merged.indices.length, 6 * 6);
  assert.equal(merged.indices[0], 1);
  assert.equal(merged.indices[4 * 6], 16);
  assert.ok(merged.uvs.every((v) => v >= 0 && v <= 1));
}

console.log('structure layer materials match across LOD tiers and descriptor; samplers mip');
