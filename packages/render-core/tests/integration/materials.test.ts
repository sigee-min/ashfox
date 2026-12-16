import { createAshfoxRuntime } from '../../../library/sdk/three/adapters/v185';
import { WORLD_WIRE_FIXTURE } from '../../../engine-core/tests/project/worldwirefix';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  decodePngBytesRgba,
  parseGlbContainer,
  type ProjectDocument,
  type TextureAsset,
} from '@ashfox/engine-core';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import { compileRenderModelGlb, loadModelGlbScene } from '@ashfox/render-core';
import {
  isThreeMesh,
  isThreeStandardMaterial,
} from '../../../../packages/render-core/src/threeGuards';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';

const buildMaterialFixtureDoc = (
  overrides: Partial<TextureAsset>,
  asPlane = false,
): ProjectDocument => {
  const base = structuredClone(exportProject().document);
  const textures: Record<string, TextureAsset> = {};
  for (const [texId, prev] of Object.entries(base.textures)) {
    textures[texId] = {
      ...prev,
      source: {
        bucket: 'inline',
        key: `${texId}.png`,
        contentType: 'image/png',
        contentHash: `sha256:${texId}`,
      },
      ...overrides,
    };
  }
  if (asPlane) {
    const nodes = { ...base.scene.nodes };
    for (const [id, node] of Object.entries(nodes)) {
      if (node.kind === 'cube') {
        nodes[id] = {
          id: node.id,
          kind: 'plane',
          name: node.name,
          parentId: node.parentId,
          coverageId: 'cutout',
          size: [4, 4],
          basis: { uAxis: [1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, 1], orientation: 'normal' },
          transform: node.transform,
          visible: node.visible,
          sidedness: 'double',
          faces: { front: node.faces.north, back: node.faces.south },
        };
      }
    }
    return { ...base, scene: { ...base.scene, nodes }, textures };
  }
  return { ...base, textures };
};

const firstMaterial = async (
  overrides: Partial<TextureAsset>,
  asPlane = false,
): Promise<THREE.Material> => {
  const handle = await loadModelGlbScene(buildMaterialFixtureDoc(overrides, asPlane));
  let found: THREE.Material | null = null;
  handle.gltfRoot.traverse((obj) => {
    if (!found && isThreeMesh(obj)) {
      found = Array.isArray(obj.material) ? obj.material[0]! : obj.material;
    }
  });
  handle.dispose();
  assert.ok(found, 'loaded GLB carries a mesh material');
  return found;
};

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

const runChecks = async () => {
  // 1. Cutout plane texture must match glTF MASK (alphaTest = 0.5, depthWrite = true).
  for (const alphaMode of [undefined, 'binary'] as const) {
    const mat = await firstMaterial(
      {
        renderSides: 'double',
        raster: {
          background: '#000000',
          backgroundAlpha: 0,
          ...(alphaMode ? { alphaMode } : {}),
          canvasDetails: baseDetails,
        },
      },
      true,
    );
    assert.ok(isThreeStandardMaterial(mat));
    assert.equal(mat.alphaTest, 0.5);
    assert.equal(mat.transparent, false);
    assert.equal(mat.depthWrite, true);
  }

  // 2. Soft-alpha / blend metadata material must preserve transparent blending with depthWrite disabled.
  {
    const mat = await firstMaterial({
      metadata: { ashfoxBlendMode: 'blend' },
      raster: {
        background: '#000000',
        backgroundAlpha: 0,
        alphaMode: 'soft',
        canvasDetails: baseDetails,
      },
    });
    assert.ok(isThreeStandardMaterial(mat));
    assert.equal(mat.transparent, true);
    assert.equal(mat.depthWrite, false);
    assert.equal(mat.alphaTest, 0);
  }

  // 3. Additive metadata must use additive unlit blending with depthWrite disabled.
  for (const overrides of [
    { metadata: { ashfoxBlendMode: 'additive' } },
    { metadata: { ashfoxBlendMode: 'blend' } },
  ]) {
    const mat = await firstMaterial({
      ...overrides,
      raster: {
        background: '#000000',
        backgroundAlpha: 0,
        canvasDetails: baseDetails,
      },
    });
    assert.equal(mat.transparent, true);
    assert.equal(mat.depthWrite, false);
    if (overrides.metadata.ashfoxBlendMode === 'additive') {
      assert.equal(mat.blending, THREE.AdditiveBlending);
      assert.equal(mat.toneMapped, false);
    }
  }

  // 4. Opaque atlas remains opaque with depthWrite enabled, zero alphaTest, and doubleSided option.
  {
    const mat = await firstMaterial({
      renderSides: 'double',
      raster: {
        background: '#222222',
        backgroundAlpha: 255,
        canvasDetails: baseDetails,
      },
    });
    assert.ok(isThreeStandardMaterial(mat));
    assert.equal(mat.transparent, false);
    assert.equal(mat.depthWrite, true);
    assert.equal(mat.alphaTest, 0);
    assert.equal(mat.side, THREE.DoubleSide);
  }

  // 5. Binary model PBR rasters survive JSON transport (compact base64 & bare Uint8Array JSON)
  //    and compile into canonical GLB metallicRoughnessTexture and normalTexture images.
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
  await checkWaterReplacement();
  console.log('render-core binary cutout depthWrite tests ok');
};
void runChecks();

const checkWaterReplacement = async () => {
  const counts = [0, 0];
  const maps = counts.map((_, i) => {
    const map = new THREE.Texture();
    map.addEventListener('dispose', () => {
      counts[i] = counts[i]! + 1;
    });
    return map;
  });
  const makeWorld = async (wet: boolean) => {
    const scene = new THREE.Scene();
    const runtime = createAshfoxRuntime({
      scene,
      loader: {
        loadAsync: async (url: string) => {
          const group = new THREE.Group();
          if (wet && !url.endsWith('horizon.glb')) {
            for (const normalMap of [maps[0]!, maps[1]!, maps[0]!]) {
              const material = new THREE.MeshStandardMaterial({ normalMap });
              material.name = 'world_water';
              group.add(new THREE.Mesh(new THREE.PlaneGeometry(), material));
            }
          } else {
            group.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
          }
          return { scene: group, animations: [] } as never;
        },
      },
    });
    const world = await runtime.loadWorld('water_scope', {
      manifest: {
        ...WORLD_WIRE_FIXTURE,
        id: 'water_scope',
        size: 64,
        chunkSize: 64,
        chunksPerAxis: 1,
        horizonFile: 'horizon.glb',
        chunks: [
          {
            cx: 0,
            cz: 0,
            boundsMin: [-32, 0, -32],
            boundsMax: [32, 16, 32],
            heightMin: 0,
            heightMax: 16,
          },
        ],
      },
      streamSidecars: false,
      enableAtmosphere: false,
      enablePost: false,
    });
    return { runtime, world };
  };
  const wet = await makeWorld(true);
  await wet.world.loadChunk(0, 0);
  assert.deepEqual(counts, [0, 0]);
  wet.world.dispose();
  assert.deepEqual(counts, [1, 1]);
  wet.world.dispose();
  assert.deepEqual(counts, [1, 1]);
  wet.runtime.dispose();
  const dry = await makeWorld(false);
  await dry.world.loadChunk(0, 0);
  dry.runtime.dispose();
  assert.deepEqual(counts, [1, 1]);
};
