import { createAshfoxRuntime } from '../../../library/sdk/three/adapters/v185';
import { WORLD_WIRE_FIXTURE } from '../../../engine-core/tests/project/worldwirefix';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  compileModelGlbBytes,
  decodePngBytesRgba,
  parseGlbContainer,
  type ProjectDocument,
  type TextureAsset,
} from '@ashfox/engine-core';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import { loadModelGlbScene } from '@ashfox/render-core';
import {
  isThreeMesh,
  isThreeStandardMaterial,
} from '../../../../packages/render-core/src/threeGuards';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';

const baseDetails = [
  { id: 'fill', color: '#8899aa', alpha: 255, x: 0, y: 0, width: 4, height: 4 },
] as const;

const firstMeshMaterial = (root: THREE.Object3D): THREE.Material | null => {
  let found: THREE.Material | null = null;
  root.traverse((o) => {
    if (!found && isThreeMesh(o)) found = Array.isArray(o.material) ? o.material[0]! : o.material;
  });
  return found;
};

const firstMaterial = async (
  overrides: Partial<TextureAsset>,
  asPlane = false,
): Promise<THREE.Material> => {
  const base = structuredClone(exportProject().document);
  const textures: Record<string, TextureAsset> = {};
  for (const [id, prev] of Object.entries(base.textures)) {
    textures[id] = {
      ...prev,
      source: {
        bucket: 'inline',
        key: `${id}.png`,
        contentType: 'image/png',
        contentHash: `sha256:${id}`,
      },
      ...overrides,
    };
  }
  const nodes = { ...base.scene.nodes };
  if (asPlane) {
    for (const [id, n] of Object.entries(nodes)) {
      if (n.kind === 'cube') {
        nodes[id] = {
          id: n.id,
          kind: 'plane',
          name: n.name,
          parentId: n.parentId,
          coverageId: 'cutout',
          size: [4, 4],
          basis: {
            uAxis: [1, 0, 0],
            vAxis: [0, 1, 0],
            normal: [0, 0, 1],
            orientation: 'normal',
          },
          transform: n.transform,
          visible: n.visible,
          sidedness: 'double',
          faces: { front: n.faces.north, back: n.faces.south },
        };
      }
    }
  }
  const handle = await loadModelGlbScene({
    ...base,
    scene: { ...base.scene, nodes },
    textures,
  });
  const found = firstMeshMaterial(handle.gltfRoot);
  handle.dispose();
  assert.ok(found);
  return found;
};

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
    const runtime = createAshfoxRuntime({
      scene: new THREE.Scene(),
      loader: {
        loadAsync: async (url: string) => {
          const group = new THREE.Group();
          if (wet && !url.endsWith('horizon.glb')) {
            for (const normalMap of [maps[0]!, maps[1]!, maps[0]!]) {
              const mat = new THREE.MeshStandardMaterial({ normalMap });
              mat.name = 'world_water';
              group.add(new THREE.Mesh(new THREE.PlaneGeometry(), mat));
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
    });
    return { runtime, world };
  };
  const wet = await makeWorld(true);
  await wet.world.loadChunk(0, 0);
  assert.deepEqual(counts, [0, 0]);
  wet.world.dispose();
  wet.world.dispose();
  assert.deepEqual(counts, [1, 1]);
  wet.runtime.dispose();
  const dry = await makeWorld(false);
  await dry.world.loadChunk(0, 0);
  dry.runtime.dispose();
  assert.deepEqual(counts, [1, 1]);
};

void (async () => {
  // 1. Cutout MASK, soft-alpha blend, additive unlit, and opaque doubleSided material modes.
  const cutout = await firstMaterial(
    {
      renderSides: 'double',
      raster: {
        background: '#000000',
        backgroundAlpha: 0,
        alphaMode: 'binary',
        canvasDetails: baseDetails,
      },
    },
    true,
  );
  assert.ok(
    isThreeStandardMaterial(cutout) &&
      cutout.alphaTest === 0.5 &&
      !cutout.transparent &&
      cutout.depthWrite,
  );

  const blend = await firstMaterial({
    metadata: { ashfoxBlendMode: 'blend' },
    raster: {
      background: '#000000',
      backgroundAlpha: 0,
      alphaMode: 'soft',
      canvasDetails: baseDetails,
    },
  });
  assert.ok(
    isThreeStandardMaterial(blend) &&
      blend.transparent &&
      !blend.depthWrite &&
      blend.alphaTest === 0,
  );

  const additive = await firstMaterial({
    metadata: { ashfoxBlendMode: 'additive' },
    raster: {
      background: '#000000',
      backgroundAlpha: 0,
      canvasDetails: baseDetails,
    },
  });
  assert.ok(
    additive.transparent &&
      !additive.depthWrite &&
      additive.blending === THREE.AdditiveBlending &&
      !additive.toneMapped,
  );

  const opaque = await firstMaterial({
    renderSides: 'double',
    raster: {
      background: '#222222',
      backgroundAlpha: 255,
      canvasDetails: baseDetails,
    },
  });
  assert.ok(
    isThreeStandardMaterial(opaque) &&
      !opaque.transparent &&
      opaque.depthWrite &&
      opaque.alphaTest === 0 &&
      opaque.side === THREE.DoubleSide,
  );

  // 2. Binary PBR rasters survive JSON transport & compile into canonical GLB metallicRoughness/normal textures.
  const mrBytes = new Uint8Array([
    255, 180, 12, 255, 220, 160, 0, 255, 200, 140, 24, 255, 240, 190, 8, 255,
  ]);
  const normalBytes = new Uint8Array([
    128, 128, 255, 255, 132, 124, 250, 255, 120, 130, 252, 255, 128, 128, 255, 255,
  ]);
  const baseDoc = structuredClone(exportProject().document);
  const texId = Object.keys(baseDoc.textures)[0]!;
  const doc = {
    ...baseDoc,
    textures: {
      ...baseDoc.textures,
      [texId]: {
        ...baseDoc.textures[texId]!,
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
    JSON.parse(encodeTransportJson(doc)),
    JSON.parse(JSON.stringify(doc)),
  ] as ProjectDocument[]) {
    const handle = await loadModelGlbScene(wireDoc);
    const loadedMat = firstMeshMaterial(handle.gltfRoot);
    handle.dispose();
    assert.ok(
      loadedMat &&
        isThreeStandardMaterial(loadedMat) &&
        loadedMat.roughnessMap &&
        loadedMat.metalnessMap &&
        loadedMat.normalMap,
    );
  }
  const parsed = parseGlbContainer<{
    materials?: {
      pbrMetallicRoughness?: { metallicRoughnessTexture?: { index: number } };
      normalTexture?: { index: number };
    }[];
    textures?: { source?: number }[];
    images?: { bufferView?: number }[];
    bufferViews?: { byteOffset?: number; byteLength: number }[];
  }>(await compileModelGlbBytes(doc, { includeLods: false }))!;
  const mat = parsed.gltf.materials![0]!;
  const readTex = (idx: number) => {
    const bv =
      parsed.gltf.bufferViews![
        parsed.gltf.images![parsed.gltf.textures![idx]!.source!]!.bufferView!
      ]!;
    return decodePngBytesRgba(
      parsed.binChunk.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength),
    )!;
  };
  assert.deepEqual(
    Array.from(readTex(mat.pbrMetallicRoughness!.metallicRoughnessTexture!.index).rgba),
    Array.from(mrBytes),
  );
  assert.deepEqual(Array.from(readTex(mat.normalTexture!.index).rgba), Array.from(normalBytes));

  await checkWaterReplacement();
  console.log('render-core binary cutout depthWrite tests ok');
})();
