import assert from 'node:assert/strict';
import * as THREE from 'three';
import type { ProjectDocument, TextureAsset } from '@ashfox/engine-core';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import { buildStandardMaterial } from '@ashfox/render-core';
import { createProjectMaterials } from '../../../../packages/render-core/src/sceneMaterials';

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
//    and match color CanvasTexture flipY = true.
{
  const fakeContext = {
    fillStyle: '',
    fillRect: () => undefined,
    putImageData: () => undefined,
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  };
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    document: { createElement: () => ({ width: 1, height: 1, getContext: () => fakeContext }) },
  };
  try {
    const mrBytes = new Uint8Array([
      255, 180, 12, 255, 220, 160, 0, 255, 200, 140, 24, 255, 240, 190, 8, 255,
    ]);
    const normalBytes = new Uint8Array([
      128, 128, 255, 255, 132, 124, 250, 255, 120, 130, 252, 255, 128, 128, 255, 255,
    ]);
    const doc = {
      format: 'ashfox-project',
      version: 1,
      name: 'pbr_json_test',
      textures: {
        'tex:pbr': makeTexture({
          id: 'tex:pbr',
          width: 2,
          height: 2,
          raster: {
            background: '#445566',
            backgroundAlpha: 255,
            canvasDetails: [],
          },
          pbr: {
            roughness: 0.7,
            metallic: 0.1,
            metallicRoughness: { width: 2, height: 2, rgba: mrBytes },
            normal: { width: 2, height: 2, rgba: normalBytes },
          },
        }),
      },
      materials: {},
      nodes: [],
      cubes: [],
      animations: {},
    } as unknown as ProjectDocument;
    for (const wireDoc of [
      JSON.parse(encodeTransportJson(doc)) as ProjectDocument,
      JSON.parse(JSON.stringify(doc)) as ProjectDocument,
    ]) {
      const lib = createProjectMaterials(wireDoc);
      const mat = lib.resolve('tex:pbr') as THREE.MeshStandardMaterial;
      assert.ok(mat instanceof THREE.MeshStandardMaterial);
      assert.ok(mat.map && mat.map.flipY === true);
      assert.ok(mat.roughnessMap instanceof THREE.DataTexture);
      assert.ok(mat.normalMap instanceof THREE.DataTexture);
      assert.equal(mat.roughnessMap.flipY, true);
      assert.equal(mat.normalMap.flipY, true);
      assert.ok(mat.roughnessMap.image.data instanceof Uint8Array);
      assert.ok(mat.normalMap.image.data instanceof Uint8Array);
      assert.deepEqual(Array.from(mat.roughnessMap.image.data), Array.from(mrBytes));
      assert.deepEqual(Array.from(mat.normalMap.image.data), Array.from(normalBytes));
      lib.dispose();
    }
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
}

console.log('render-core binary cutout depthWrite tests ok');
