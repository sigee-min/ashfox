import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  decodePngBytesRgba,
  parseGlbContainer,
  type ProjectDocument,
  type TextureAsset,
} from '@ashfox/engine-core';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import { buildStandardMaterial, compileRenderModelGlb } from '@ashfox/render-core';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';

const makeTexture = (overrides: Partial<TextureAsset>): TextureAsset => ({
  id: 'tex:test',
  name: 'test',
  width: 64,
  height: 64,
  source: {
    bucket: 'inline',
    key: 'test.png',
    contentType: 'image/png',
    contentHash: 'sha256:test',
  },
  visible: true,
  sampling: 'nearest',
  colorSpace: 'srgb',
  renderMode: 'default',
  renderSides: 'auto',
  ...overrides,
});

const baseDetails = [
  {
    id: 'fill',
    color: '#8899aa',
    alpha: 255,
    x: 0,
    y: 0,
    width: 4,
    height: 4,
  },
] as const;

// 1. Binary cutout atlas (backgroundAlpha === 0, !additive, !softAlpha) must match glTF MASK.
for (const alphaMode of [undefined, 'binary'] as const) {
  const mat = buildStandardMaterial(
    {
      texture: makeTexture({
        renderSides: 'double',
        raster: {
          background: '#000000',
          backgroundAlpha: 0,
          ...(alphaMode ? { alphaMode } : {}),
          canvasDetails: baseDetails,
        },
      }),
      map: null,
      mrMap: null,
    },
    0,
  );
  assert.ok(mat instanceof THREE.MeshStandardMaterial);
  assert.equal(mat.alphaTest, 0.5);
  assert.equal(mat.transparent, false);
  assert.equal(mat.depthWrite, true);
  assert.equal(mat.side, THREE.DoubleSide);
  mat.dispose();
}

// 2. Soft-alpha atlas must preserve transparent blending with depthWrite disabled.
{
  const mat = buildStandardMaterial(
    {
      texture: makeTexture({
        raster: {
          background: '#000000',
          backgroundAlpha: 0,
          alphaMode: 'soft',
          canvasDetails: baseDetails,
        },
      }),
      map: null,
      mrMap: null,
    },
    0,
  );
  assert.ok(mat instanceof THREE.MeshStandardMaterial);
  assert.equal(mat.transparent, true);
  assert.equal(mat.depthWrite, false);
  assert.equal(mat.alphaTest, 0);
  mat.dispose();
}

// 3. Additive atlas (renderMode or metadata) must use additive unlit blending with depthWrite disabled.
for (const overrides of [
  { renderMode: 'additive' as const },
  { metadata: { ashfoxBlendMode: 'additive' } },
]) {
  const mat = buildStandardMaterial(
    {
      texture: makeTexture({
        ...overrides,
        raster: {
          background: '#000000',
          backgroundAlpha: 0,
          canvasDetails: baseDetails,
        },
      }),
      map: null,
      mrMap: null,
    },
    0,
  );
  assert.ok(mat instanceof THREE.MeshBasicMaterial);
  assert.equal(mat.transparent, true);
  assert.equal(mat.depthWrite, false);
  assert.equal(mat.blending, THREE.AdditiveBlending);
  mat.dispose();
}

// 4. Opaque atlas remains opaque with depthWrite enabled and zero alphaTest.
{
  const mat = buildStandardMaterial(
    {
      texture: makeTexture({
        raster: {
          background: '#222222',
          backgroundAlpha: 255,
          canvasDetails: baseDetails,
        },
      }),
      map: null,
      mrMap: null,
    },
    0,
  );
  assert.ok(mat instanceof THREE.MeshStandardMaterial);
  assert.equal(mat.transparent, false);
  assert.equal(mat.depthWrite, true);
  assert.equal(mat.alphaTest, 0);
  mat.dispose();
}

// 5. Binary model PBR rasters survive JSON transport (compact base64 & bare Uint8Array JSON)
//    and compile into canonical GLB metallicRoughnessTexture and normalTexture images.
{
  const mrBytes = new Uint8Array([
    255, 180, 12, 255, 220, 160, 0, 255, 200, 140, 24, 255, 240, 190, 8, 255,
  ]);
  const normalBytes = new Uint8Array([
    128, 128, 255, 255, 132, 124, 250, 255, 120, 130, 252, 255, 128, 128, 255, 255,
  ]);
  const baseDoc = structuredClone(exportProject().document);
  const texId = Object.keys(baseDoc.textures)[0]!;
  const baseTex = baseDoc.textures[texId]!;
  const doc = {
    ...baseDoc,
    textures: {
      ...baseDoc.textures,
      [texId]: {
        ...baseTex,
        pbr: {
          roughness: 0.7,
          metallic: 0.1,
          metallicRoughness: { width: 2, height: 2, rgba: mrBytes },
          normal: { width: 2, height: 2, rgba: normalBytes },
        },
      },
    },
  } as unknown as ProjectDocument;
  const runChecks = async () => {
    for (const wireDoc of [
      JSON.parse(encodeTransportJson(doc)) as ProjectDocument,
      JSON.parse(JSON.stringify(doc)) as ProjectDocument,
    ]) {
      const glbBytes = await compileRenderModelGlb(wireDoc);
      const parsed = parseGlbContainer<{
        materials?: Array<{
          pbrMetallicRoughness?: { metallicRoughnessTexture?: { index: number } };
          normalTexture?: { index: number };
        }>;
        textures?: Array<{ source?: number }>;
        images?: Array<{ bufferView?: number }>;
        bufferViews?: Array<{ byteOffset?: number; byteLength: number }>;
      }>(glbBytes);
      assert.ok(parsed);
      const mat = parsed.gltf.materials?.[0];
      assert.ok(mat?.pbrMetallicRoughness?.metallicRoughnessTexture);
      assert.ok(mat?.normalTexture);
      const readTexBytes = (texIndex: number): Uint8Array => {
        const imgIdx = parsed.gltf.textures![texIndex]!.source!;
        const bv = parsed.gltf.bufferViews![parsed.gltf.images![imgIdx]!.bufferView!]!;
        const off = bv.byteOffset ?? 0;
        return parsed.binChunk.subarray(off, off + bv.byteLength);
      };
      const decodedMr = decodePngBytesRgba(
        readTexBytes(mat.pbrMetallicRoughness.metallicRoughnessTexture.index),
      );
      const decodedNormal = decodePngBytesRgba(readTexBytes(mat.normalTexture.index));
      assert.ok(decodedMr && decodedNormal);
      assert.deepEqual(Array.from(decodedMr.rgba), Array.from(mrBytes));
      assert.deepEqual(Array.from(decodedNormal.rgba), Array.from(normalBytes));
    }
  };
  void (async () => {
    await runChecks();
    console.log('render-core binary cutout depthWrite tests ok');
  })();
}
