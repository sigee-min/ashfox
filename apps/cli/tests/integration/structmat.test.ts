import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  buildStructureGlbBytes,
  compileDirectoryWorkspace,
  resolveStructureLayerMaterial,
  virtualLibrarySpecifierFromPath,
  type StructureBakedMesh,
  type TextureAsset,
} from '@ashfox/engine-core';
import { appendBakedBatches } from '../../../../packages/render-core/src/structureMaterials';

// Preview/export parity: the render-core structure preview projects the same engine layer
// descriptor that the glTF exporter serializes (engine-core tests/export/structmat.test.ts).
const LAYERS: readonly StructureBakedMesh['batches'][number]['layer'][] = [
  'opaque',
  'cutout',
  'emissive',
  'translucent',
  'sun_shaft',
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

const TEXTURES = [
  makeTexture('plain'),
  makeTexture('double', { renderSides: 'double' }),
  makeTexture('glow', { renderMode: 'emissive' }),
  makeTexture('beam', { renderMode: 'additive' }),
  makeTexture('pbr', { pbr: { roughness: 0.2, metallic: 0.1 } }),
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
    assert.equal(mat.roughness, policy.roughness, `${label} roughness`);
    assert.equal(mat.metalness, policy.metallic, `${label} metalness`);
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
          entries: [{ name: 'modern_gallery', path: 'modern_gallery.ashfox' }],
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
  ['assets/structures/modern_gallery.ashfox', 'assets/models/wall_lantern.ashfox'].map((p) => ({
    path: p,
    source: fs.readFileSync(path.join(showcase, p), 'utf8'),
  })),
  loadStdLibs(path.join(REPO_ROOT, 'library/std'), '', new Map()),
);
assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
const prod = compiled.ok ? compiled.products.find((p) => p.kind === 'structure') : undefined;
assert.ok(prod?.kind === 'structure');
const { bakedMesh } = prod.structure;
const glb = buildStructureGlbBytes(prod.structure, { encoding: 'portable', includeLods: false });
const jsonLen = new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
const gltf = JSON.parse(Buffer.from(glb.subarray(20, 20 + jsonLen)).toString('utf8')) as {
  textures: { name?: string; sampler?: number }[];
  samplers: { minFilter?: number }[];
  materials: {
    name?: string;
    alphaMode?: string;
    doubleSided?: boolean;
    pbrMetallicRoughness?: { baseColorFactor?: number[] };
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
  const shipped = gltf.materials.filter((m) => m.name === name);
  assert.ok(shipped.length > 0, `${batch.layer}/${name} exported`);
  const match = shipped.some(
    (m) =>
      (m.alphaMode === 'BLEND') === mat.transparent &&
      (m.pbrMetallicRoughness?.baseColorFactor?.[3] ?? 1) === mat.opacity &&
      (m.doubleSided === true) === (mat.side === THREE.DoubleSide),
  );
  assert.ok(match, `${batch.layer}/${name} preview matches shipped material`);
  const shippedTex = gltf.textures.find((t) => t.name === name);
  const map = (mat as THREE.MeshStandardMaterial).map;
  if (batch.layer !== 'sun_shaft' && shippedTex?.sampler !== undefined && map) {
    const min = gltf.samplers[shippedTex.sampler]!.minFilter!;
    assert.equal(map.minFilter, THREE_MIN[min], `${batch.layer}/${name} minFilter`);
  }
  if (batch.layer === 'translucent') {
    assert.equal(mat.transparent, true);
    assert.equal(mat.opacity, 0.45);
  }
});
for (const dispose of disposables) dispose();

console.log('render-core structure layer materials match the engine descriptor and shipped GLB');
