import assert from 'node:assert/strict';
import { resolveStructureLayerMaterial } from '../../src/compiler/structure/layerMaterial';
import type { StructureBakedBatch } from '../../src/compiler/structure/contract';
import type { TextureAsset } from '../../src/model/texture';
import { PBR_OCCLUSION_STRENGTH } from '../../src/model';
import { buildPackedStructureAtlases } from '../../src/compiler/structure/mesh/atlas';
import {
  readGltfTextureFilter,
  resolveAssetTextureFilter,
  resolvePackedAtlasFilter,
} from '../../src/model/textureFilter';
import type { GltfMaterial, GltfSampler } from '../../src/export/targets/gltf/contract';
import { buildLod1BaseMatMap } from '../../src/export/targets/gltf/lod/lodEmit';
import { resolveLodMaterial } from '../../src/export/targets/gltf/lod/lodMat';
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

// 1. LOD0 (structure registry) and LOD1 (lodMat) serialize the same descriptor per layer.
for (const tex of TEXTURES) {
  for (const layer of LAYERS) {
    const reg = createMaterialRegistry(new Map([[tex.id, 0]]), new Map());
    const lod0 = reg.materials[getLayerMaterialIndex(reg, tex, layer)]!;
    const st = {
      textures: [],
      images: [],
      samplers: [],
      materials: [] as GltfMaterial[],
      bvOff: 0,
      writer: new GltfBinaryWriter(),
      usesTextureTransform: false,
    };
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
const packed = buildPackedStructureAtlases([
  { layer: 'opaque', tileId: 'stone_bricks' },
  { layer: 'opaque', tileId: 'oak_planks' },
  { layer: 'emissive', tileId: 'glowstone' },
  { layer: 'cutout', tileId: 'leaves' },
]);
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
  const st = {
    textures: [{ sampler: 0, source: 0, name: tex.name }],
    images: [],
    samplers: [],
    materials: [...reg.materials],
    bvOff: 0,
    writer: new GltfBinaryWriter(),
    usesTextureTransform: false,
  };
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
  const px = { width: 1, height: 1, rgba: new Uint8Array([255, 255, 255, 255]) };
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
    const st = {
      textures: [],
      images: [],
      samplers: [],
      materials: [] as GltfMaterial[],
      bvOff: 0,
      writer: new GltfBinaryWriter(),
      usesTextureTransform: false,
    };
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

console.log('structure layer materials match across LOD tiers and descriptor; samplers mip');
