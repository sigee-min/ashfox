import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import {
  PBR_OCCLUSION_STRENGTH,
  buildStructureGlbBytes,
  compileDirectoryWorkspace,
  encodeCanonicalPng,
  rasterizeCanonicalTexture,
  resolveStructureLayerMaterial,
  virtualLibrarySpecifierFromPath,
  type CompiledModel,
  type StructureBakedMesh,
  type TextureAsset,
} from '@ashfox/engine-core';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import { appendBakedBatches } from '../../../../packages/render-core/src/structureMaterials';
import { appendCustomInstances } from '../../../../packages/render-core/src/structureProps';

// Preview/export parity: the render-core structure preview projects the same engine layer
// descriptor that the glTF exporter serializes (engine-core tests/export/structmat.test.ts).
const LAYERS: readonly StructureBakedMesh['batches'][number]['layer'][] = [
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
  ...overrides,
});

// Linear data PNG for the PBR maps (ORM: AO 228 in R, roughness in G, metalness in B).
const dataPng = (background: string): string =>
  Buffer.from(
    encodeCanonicalPng(
      rasterizeCanonicalTexture(4, 4, {
        background,
        backgroundAlpha: 255,
        canvasDetails: [],
        alphaMasks: [],
      }),
    ),
  ).toString('base64');

const TEXTURES = [
  makeTexture('plain'),
  makeTexture('double', { renderSides: 'double' }),
  makeTexture('glow', { renderMode: 'emissive' }),
  makeTexture('beam', { renderMode: 'additive' }),
  makeTexture('pbr', { pbr: { roughness: 0.2, metallic: 0.1 } }),
  makeTexture('orm', {
    pbr: {
      roughness: 0.7,
      metallic: 0,
      metallicRoughnessPngBase64: dataPng('#e4b200'),
      normalPngBase64: dataPng('#8080ff'),
    },
  }),
];

// Headless canvas stub: the preview rasterizes structure tiles through a 2D canvas.
const fakeContext = {
  fillStyle: '',
  fillRect: () => undefined,
  putImageData: () => undefined,
  createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
};
(globalThis as { window?: unknown }).window = {
  document: { createElement: () => ({ width: 1, height: 1, getContext: () => fakeContext }) },
};

// Every (texture, layer) pair goes through the real preview path, one triangle per batch.
const synthetic: StructureBakedMesh = {
  batches: TEXTURES.flatMap((tex) =>
    LAYERS.map((layer) => ({
      layer,
      textureId: tex.id,
      positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
      normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
      uvs: [0, 0, 1, 0, 0, 1],
      colors: [1, 1, 1, 1, 1, 1, 1, 1, 1],
      indices: [0, 1, 2],
    })),
  ),
  textures: Object.fromEntries(TEXTURES.map((tex) => [tex.id, tex])),
  instances: [],
  rawFaceCount: 0,
  mergedQuadCount: 0,
};
const layerRoot = new THREE.Group();
const layerDisposables: (() => void)[] = [];
appendBakedBatches(layerRoot, synthetic, false, null, layerDisposables);
assert.equal(layerRoot.children.length, synthetic.batches.length);
synthetic.batches.forEach((batch, i) => {
  const tex = synthetic.textures[batch.textureId]!;
  const layer = batch.layer;
  const label = `${tex.id}/${layer}`;
  const policy = resolveStructureLayerMaterial(layer, tex);
  const mat = (layerRoot.children[i] as THREE.Mesh).material as THREE.Material;
  const blended = policy.alphaMode === 'BLEND';
  assert.equal(mat instanceof THREE.MeshBasicMaterial, policy.unlit, `${label} unlit`);
  assert.equal(mat.opacity, policy.opacity, `${label} opacity`);
  assert.equal(mat.transparent, blended, `${label} transparent`);
  assert.equal(mat.depthWrite, !blended, `${label} depthWrite`);
  assert.equal(mat.alphaTest, policy.alphaCutoff ?? 0, `${label} alphaTest`);
  assert.equal(mat.side, policy.doubleSided ? THREE.DoubleSide : THREE.FrontSide, label);
  assert.equal(
    mat.blending,
    policy.blendMode === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending,
    `${label} blending`,
  );
  if (mat instanceof THREE.MeshStandardMaterial) {
    // An ORM texture replaces the scalar factors (1/1) and is the occlusion map, as exported.
    const orm = tex.pbr?.metallicRoughnessPngBase64 !== undefined;
    assert.equal(mat.roughness, orm ? 1 : policy.roughness, `${label} roughness`);
    assert.equal(mat.metalness, orm ? 1 : policy.metallic, `${label} metalness`);
    assert.equal(mat.roughnessMap !== null, orm, `${label} roughnessMap`);
    assert.equal(mat.metalnessMap, mat.roughnessMap, `${label} metalnessMap`);
    assert.equal(mat.aoMap, mat.roughnessMap, `${label} aoMap is ORM.R`);
    if (orm) {
      assert.equal(mat.aoMapIntensity, PBR_OCCLUSION_STRENGTH, `${label} aoMapIntensity`);
      assert.equal(mat.roughnessMap!.colorSpace, THREE.NoColorSpace, `${label} ORM linear`);
      assert.equal(mat.roughnessMap!.flipY, false, `${label} ORM glTF UV origin`);
    }
    const normal = tex.pbr?.normalPngBase64 !== undefined;
    assert.equal(mat.normalMap !== null, normal, `${label} normalMap`);
    if (normal) {
      assert.deepEqual(
        mat.normalScale.toArray(),
        [policy.normalScale, -policy.normalScale],
        `${label} normalScale`,
      );
    }
    const e = policy.emissiveFactor ?? [0, 0, 0];
    assert.deepEqual(mat.emissive.toArray(), [...e], `${label} emissive color`);
    assert.equal(mat.emissiveIntensity, 1, `${label} emissive intensity`);
  }
});
for (const dispose of layerDisposables) dispose();

// Shipped values the descriptor pins (the old preview table drifted from these).
assert.equal(resolveStructureLayerMaterial('translucent', TEXTURES[0]!).opacity, 0.45);
assert.deepEqual(resolveStructureLayerMaterial('emissive', TEXTURES[0]!).emissiveFactor, [1, 1, 1]);

// Call-site parity: the real preview path (appendBakedBatches) over a compiled std structure
// with a translucent batch shows the material the exported GLB ships for that batch.
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const loadStdLibs = (dir: string, rel: string, out: Map<string, string>): Map<string, string> => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) loadStdLibs(path.join(dir, e.name), next, out);
    else if (e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(path.join(dir, e.name), 'utf8'));
    }
  }
  return out;
};
const showcase = path.join(REPO_ROOT, 'showcase');
const compiled = compileDirectoryWorkspace(
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'structmat',
    packages: [
      {
        name: 'structures',
        root: 'assets/structures',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'tavern', path: 'tavern.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'wall_lantern', path: 'wall_lantern.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  }),
  ['assets/structures/tavern.ashfox', 'assets/models/wall_lantern.ashfox'].map((p) => ({
    path: p,
    source: fs.readFileSync(path.join(showcase, p), 'utf8'),
  })),
  loadStdLibs(path.join(REPO_ROOT, 'library/std'), '', new Map()),
);
assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
const prod = compiled.ok ? compiled.products.find((p) => p.kind === 'structure') : undefined;
assert.ok(prod?.kind === 'structure');
const { bakedMesh } = prod.structure;
const glb = buildStructureGlbBytes(prod.structure, { includeLods: false });
const jsonLen = new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
const gltf = JSON.parse(Buffer.from(glb.subarray(20, 20 + jsonLen)).toString('utf8')) as {
  textures: { name?: string; sampler?: number }[];
  samplers: { minFilter?: number }[];
  materials: {
    name?: string;
    alphaMode?: string;
    doubleSided?: boolean;
    pbrMetallicRoughness?: { baseColorFactor?: number[]; metallicRoughnessTexture?: unknown };
    occlusionTexture?: { strength?: number };
    normalTexture?: { scale?: number };
  }[];
};
const THREE_MIN: Readonly<Record<number, THREE.TextureFilter>> = {
  9728: THREE.NearestFilter,
  9729: THREE.LinearFilter,
  9984: THREE.NearestMipmapNearestFilter,
  9987: THREE.LinearMipmapLinearFilter,
};
const root = new THREE.Group();
const disposables: (() => void)[] = [];
appendBakedBatches(root, bakedMesh, false, null, disposables);
const batches = bakedMesh.batches.filter((b) => b.positions.length > 0 && b.indices.length > 0);
assert.equal(root.children.length, batches.length);
assert.ok(
  batches.some((b) => b.layer === 'translucent'),
  'fixture has a translucent batch',
);
batches.forEach((batch, i) => {
  const mat = (root.children[i] as THREE.Mesh).material as THREE.Material;
  const name = bakedMesh.textures[batch.textureId]!.name;
  const collapsedName = batch.layer === 'opaque' ? `${prod.structure.id}_atlas_opaque` : name;
  const shipped = gltf.materials.filter((m) => m.name === name || m.name === collapsedName);
  assert.ok(shipped.length > 0, `${batch.layer}/${name} exported`);
  const match = shipped.some(
    (m) =>
      (m.alphaMode === 'BLEND') === mat.transparent &&
      (m.pbrMetallicRoughness?.baseColorFactor?.[3] ?? 1) === mat.opacity &&
      (m.doubleSided === true) === (mat.side === THREE.DoubleSide) &&
      // Shipped ORM occlusion (contact AO in R) and normals are previewed on lit layers; the
      // unlit extension tells runtimes to ignore them, as the basic preview material does.
      (!(mat instanceof THREE.MeshStandardMaterial) ||
        ((m.occlusionTexture === undefined
          ? mat.aoMap === null
          : mat.aoMap !== null &&
            mat.roughnessMap !== null &&
            mat.aoMapIntensity === m.occlusionTexture.strength) &&
          (m.normalTexture === undefined) === (mat.normalMap === null))),
  );
  assert.ok(match, `${batch.layer}/${name} preview matches shipped material`);
  const shippedTex = gltf.textures.find((t) => t.name === name || t.name === collapsedName);
  const map = (mat as THREE.MeshStandardMaterial).map;
  if (
    shippedTex &&
    (shippedTex.name === name || name === 'struct_atlas_opaque') &&
    shippedTex.sampler !== undefined &&
    map
  ) {
    const min = gltf.samplers[shippedTex.sampler]!.minFilter!;
    assert.equal(map.minFilter, THREE_MIN[min], `${batch.layer}/${name} minFilter`);
  }
  if (batch.layer === 'translucent') {
    assert.equal(mat.transparent, true);
    assert.equal(mat.opacity, 0.45);
  }
});
for (const dispose of disposables) dispose();

// Real compiled structure binary PBR rasters survive JSON wire transport with flipY = false.
for (const wireMesh of [
  JSON.parse(encodeTransportJson(bakedMesh)) as StructureBakedMesh,
  JSON.parse(JSON.stringify(bakedMesh)) as StructureBakedMesh,
]) {
  const wireRoot = new THREE.Group();
  const wireDisposables: (() => void)[] = [];
  appendBakedBatches(wireRoot, wireMesh, false, null, wireDisposables);
  assert.equal(wireRoot.children.length, bakedMesh.batches.length);
  const opaqueIdx = wireMesh.batches.findIndex((b) => b.layer === 'opaque');
  assert.ok(opaqueIdx >= 0);
  const mat = (wireRoot.children[opaqueIdx] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  assert.ok(mat.map instanceof THREE.DataTexture);
  assert.ok(mat.roughnessMap instanceof THREE.DataTexture);
  assert.ok(mat.normalMap instanceof THREE.DataTexture);
  assert.equal(mat.map.flipY, false);
  assert.equal(mat.roughnessMap.flipY, false);
  assert.equal(mat.normalMap.flipY, false);
  assert.ok(mat.roughnessMap.image.data instanceof Uint8Array);
  const origTex: TextureAsset = bakedMesh.textures[wireMesh.batches[opaqueIdx]!.textureId]!;
  assert.deepEqual(
    Array.from(mat.roughnessMap.image.data),
    Array.from(origTex.pbr!.metallicRoughness!.rgba),
  );
  for (const dispose of wireDisposables) dispose();
}

// Animated custom structure props export to static rigid InstancedMesh geometry in rest pose.
const runCustomPropCheck = async (): Promise<void> => {
  const doc = exportProject().document;
  const boneId = Object.keys(doc.scene.nodes).find((k) => doc.scene.nodes[k]?.kind === 'bone')!;
  assert.ok(boneId, 'fixture prop has a root bone');
  const animatedModel: CompiledModel = {
    id: doc.id,
    name: doc.name,
    forward: doc.settings.forward,
    textureDensity: 16,
    textureResolution: [
      doc.settings.textureResolution.width,
      doc.settings.textureResolution.height,
    ],
    scene: doc.scene,
    textures: doc.textures,
    animations: {
      sway: {
        id: 'sway',
        name: 'sway',
        durationSeconds: 1,
        fps: 24,
        loop: 'loop',
        triggers: {},
        channels: {
          swayRot: {
            id: 'swayRot',
            targetNodeId: boneId,
            property: 'rotation',
            keys: [
              { id: 'sway_k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
              { id: 'sway_k1', timeSeconds: 1, value: [0, 20, 0], interpolation: 'linear' },
            ],
          },
        },
      },
    },
  };
  const propRoot = new THREE.Group();
  const propDisposables: (() => void)[] = [];
  await appendCustomInstances(
    propRoot,
    {
      ...bakedMesh,
      instances: [
        { assetKey: 'animated_fox', translation: [4, 2, 0], rotation: 0 },
        { assetKey: 'animated_fox', translation: [8, 2, 0], rotation: 90 },
      ],
    },
    { animated_fox: animatedModel },
    undefined,
    propDisposables,
  );
  assert.ok(propRoot.children.length > 0, 'animated custom prop emits InstancedMesh geometry');
  for (const child of propRoot.children) {
    assert.ok(child instanceof THREE.InstancedMesh, 'custom prop renders as InstancedMesh');
    assert.ok(
      !(child instanceof THREE.SkinnedMesh),
      'custom prop is baked rigid, never SkinnedMesh',
    );
    assert.equal(child.count, 2);
    child.geometry.computeBoundingBox();
    const size = child.geometry.boundingBox!.getSize(new THREE.Vector3());
    assert.ok(size.x > 0.1 && size.y > 0.1 && size.z > 0.1, 'rest-pose bounds stay non-degenerate');
  }
  for (const dispose of propDisposables) dispose();
  console.log('render-core structure layer materials match the engine descriptor and shipped GLB');
};
void runCustomPropCheck();
