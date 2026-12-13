import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_LIGHT_BAKE_ATTRIBUTE } from '../../../library/sdk/spec/worldManifest';
import { WORLD_WATER_TUNING } from '../../../library/sdk/spec/water';
import {
  bindWorldRootPom,
  createAshfoxWorldAtmosphere,
} from '../../../library/sdk/three/adapters/v185';
import { POM_BOUNDS_ATTRIBUTE, POM_BOUNDS_LAYOUT } from '../../../library/sdk/spec/surface';
import { buildStructureGlbBytes, compileStructureUnits, parseStructureSource } from '../../src';
import { appendQuadBounds, propFaceBounds } from '../../src/compiler/structure/mesh/faceBounds';
import { collapseStructureBatches } from '../../src/export/targets/gltf/structure/structureAtlas';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { weldPrimitiveGeometry } from '../../src/export/targets/gltf/mesh/weld';
import {
  decodeMeshoptGltfView,
  waitForMeshoptEncoder,
} from '../../src/export/targets/gltf/mesh/meshopt';

const quad = [0, 1, 2, 0, 2, 3];
const positions = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const normals = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const uvs = [1, 0.125, 1, 0.875, 0.25, 0.875, 0.25, 0.125];
const repeat = (rect: number[]) => [...rect, ...rect, ...rect, ...rect];
const bounds = repeat([0.25, 0.125, 1, 0.875]);
assert.deepEqual(propFaceBounds(uvs, quad), bounds);
const two: number[] = [];
appendQuadBounds(two, [...uvs, 0, 0, 0, 1, 1, 1, 1, 0]);
assert.deepEqual(two, [...bounds, ...repeat([0, 0, 1, 1])]);
const welded = weldPrimitiveGeometry({
  positions: [...positions, ...positions],
  normals: [...normals, ...normals],
  uvs: [...uvs, ...uvs],
  indices: [...quad, ...quad.map((i) => i + 4)],
  pomBounds: two,
});
assert.equal(welded.positions.length, 24);
assert.deepEqual(Array.from(welded.pomBounds!), two);

const file = 'wall.ashfox';
const source = `ashfox 1
structure wall {
 size = (8b,4b,4b);
 palette { b = "minecraft:bricks"; c = "minecraft:cobblestone"; }
 box { from = (0b,0b,0b); to = (3b,3b,0b); block = b; }
 box { from = (4b,0b,0b); to = (7b,3b,0b); block = c; }
 box { from = (7b,0b,1b); to = (7b,3b,3b); block = c; }
}`;
const product = compileStructureUnits(
  file,
  new Map([[file, parseStructureSource(source, file)]]),
  {},
  (_o, spec) => spec,
);
const { textures, batches } = product.bakedMesh;
const texture = textures[batches[0]!.textureId]!;
const prop = { layer: 'opaque' as const, texture, positions, normals, uvs, indices: quad };
const packed = collapseStructureBatches([], {}, [prop], 'prop').batches[0]!;
assert.deepEqual(
  packed.pomBounds,
  repeat([packed.uvs[4]!, packed.uvs[1]!, packed.uvs[0]!, packed.uvs[3]!]),
);
const tiled = {
  ...batches[0]!,
  positions,
  normals,
  uvs: [0.25, 1, 0.25, 0, 2.5, 0, 2.5, 1],
  indices: quad,
  colors: new Array<number>(12).fill(1),
  pomBounds: repeat([0, 0, 1, 1]),
};
const split = collapseStructureBatches([tiled], textures, [], 'tiles').batches[0]!;
assert.equal(split.pomBounds.length, 48);
for (let i = 0; i < 3; i++) {
  const off = i * 8;
  assert.deepEqual(
    split.pomBounds.slice(i * 16, i * 16 + 16),
    repeat([split.uvs[off]!, split.uvs[off + 3]!, split.uvs[off + 4]!, split.uvs[off + 1]!]),
  );
}
const width = (i: number) => split.pomBounds[i + 2]! - split.pomBounds[i]!;
assert.equal(width(0), width(16) * 0.75);
assert.equal(width(32), width(16) * 0.5);

function atlasMesh(hasHeight = true, hasBounds = true, depth = 0.04) {
  const map = new THREE.DataTexture(new Uint8Array(64), 4, 4);
  const material = new THREE.MeshStandardMaterial({ map, roughnessMap: hasHeight ? map : null });
  material.userData.pomDepthM = depth;
  const geometry = new THREE.BoxGeometry();
  if (hasBounds)
    geometry.setAttribute(
      POM_BOUNDS_ATTRIBUTE.toLowerCase(),
      new THREE.Uint16BufferAttribute(
        new Uint16Array(geometry.getAttribute('position').count * 4),
        4,
        true,
      ),
    );
  return new THREE.Mesh(geometry, material);
}

function compile(material: THREE.MeshStandardMaterial) {
  const shader = {
    ...THREE.ShaderLib.standard,
    uniforms: {},
  } as THREE.WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  return shader;
}

function program(hasHeight: boolean, hasBounds: boolean, depth: number) {
  const mesh = atlasMesh(hasHeight, hasBounds, depth);
  const { material, geometry } = mesh;
  try {
    bindWorldRootPom(mesh, mesh, { quality: 'high' });
    const shader = compile(material);
    const enabled = hasHeight && hasBounds && depth <= 0.05;
    assert.equal(material.customProgramCacheKey().includes('|pom:'), enabled);
    assert.equal(shader.fragmentShader.includes('ashfoxTerrainPomUv'), enabled);
    if (enabled) {
      // The area guard must stay inside the positive-depth path for exact edge lighting.
      assert.match(shader.fragmentShader, /if \(ashfoxDepth > 0\.0\) \{\s+float area =/);
      geometry.deleteAttribute(POM_BOUNDS_ATTRIBUTE.toLowerCase());
      bindWorldRootPom(mesh, mesh, { quality: 'high' });
      assert.ok(!material.customProgramCacheKey().includes('|pom:'));
    }
  } finally {
    geometry.dispose();
    material.dispose();
    material.map!.dispose();
  }
}
program(true, true, 0.05);
program(true, true, 0.051);
program(true, false, 0.04);
program(false, true, 0.04);

function checkVariants() {
  const first = atlasMesh();
  const baked = new THREE.Mesh(first.geometry.clone(), first.material);
  baked.geometry.setAttribute(
    WORLD_LIGHT_BAKE_ATTRIBUTE.toLowerCase(),
    new THREE.Float32BufferAttribute(
      new Float32Array(baked.geometry.getAttribute('position').count * 4),
      4,
    ),
  );
  const root = new THREE.Group().add(first, baked);
  const atmo = createAshfoxWorldAtmosphere(new THREE.Scene(), undefined, { quality: 'high' });
  try {
    atmo.attach(new THREE.Group());
    const declaration = 'attribute vec4 ' + POM_BOUNDS_ATTRIBUTE.toLowerCase() + ';';
    for (let i = 0; i < 2; i++) {
      atmo.prepareRoot(root);
      assert.notEqual(first.material, baked.material);
      for (const mesh of [first, baked]) {
        const shader = compile(mesh.material);
        assert.equal(shader.vertexShader.split(declaration).length - 1, 1);
        assert.equal(Boolean(mesh.material.defines?.ASHFOX_HAS_LIGHT_BAKE), mesh === baked);
      }
    }
  } finally {
    atmo.dispose();
    first.geometry.dispose();
    baked.geometry.dispose();
    first.material.map!.dispose();
    first.material.dispose();
  }
}
checkVariants();

function checkRebind() {
  const mesh = atlasMesh();
  const { material } = mesh;
  try {
    bindWorldRootPom(mesh, mesh, { quality: 'high', sunElevation: { value: 0.8 } });
    const shader = compile(material);
    const key = material.customProgramCacheKey();
    const version = material.version;
    assert.equal(shader.uniforms.uAshfoxAtlasDepth!.value, 0.04);
    material.userData.pomDepthM = 0.01;
    const sunElevation = { value: 0.3 };
    const waterTuning = { ...WORLD_WATER_TUNING, pomFadeStartM: 2, pomFadeEndM: 6 };
    bindWorldRootPom(mesh, mesh, { quality: 'high', sunElevation, waterTuning });
    assert.equal(material.customProgramCacheKey(), key);
    assert.equal(material.version, version);
    sunElevation.value = 0.2;
    for (const { uniforms } of [shader, compile(material)]) {
      assert.equal(uniforms.uAshfoxAtlasDepth!.value, 0.01);
      assert.equal(uniforms.uAshfoxSunElevation!.value, 0.2);
      assert.equal(uniforms.uAshfoxPomFadeStart!.value, 2);
      assert.equal(uniforms.uAshfoxPomFadeEnd!.value, 6);
    }
  } finally {
    mesh.geometry.dispose();
    material.map!.dispose();
    material.dispose();
  }
}
checkRebind();

function checkGlb(glb: Uint8Array, compressed: boolean) {
  const length = new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
  const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length))) as GltfDocument;
  const bin = glb.subarray(28 + length);
  let textured = 0;
  for (const mesh of doc.meshes!)
    for (const prim of mesh.primitives) {
      const id = prim.attributes[POM_BOUNDS_ATTRIBUTE];
      const depth = doc.materials![prim.material!]!.extras?.pomDepthM;
      assert.equal(id !== undefined, Boolean(depth));
      if (id === undefined) continue;
      textured++;
      const accessor = doc.accessors![id]!;
      assert.equal(accessor.type, POM_BOUNDS_LAYOUT.type);
      assert.equal(accessor.componentType, POM_BOUNDS_LAYOUT.componentType);
      assert.equal(accessor.normalized, true);
      assert.equal(accessor.count, doc.accessors![prim.attributes.POSITION]!.count);
      const read = (index: number) => {
        const view = doc.bufferViews![doc.accessors![index]!.bufferView]!;
        const ext = view.extensions?.EXT_meshopt_compression;
        if (compressed) assert.ok(ext);
        const raw = ext
          ? decodeMeshoptGltfView(
              bin.subarray(ext.byteOffset, ext.byteOffset + ext.byteLength),
              ext,
            )
          : bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
        assert.ok(raw);
        return new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
      };
      const values = read(id);
      const ids = read(prim.indices!);
      const face = (index: number) => values.slice(index * 4, index * 4 + 4);
      const unique = new Set<string>();
      for (let i = 0; i < ids.length; i += 3) {
        const rect = face(ids[i]!);
        assert.deepEqual(rect, face(ids[i + 1]!));
        assert.deepEqual(rect, face(ids[i + 2]!));
        assert.ok(rect[0]! < rect[2]! && rect[1]! < rect[3]!);
        unique.add(rect.join(','));
      }
      assert.ok(unique.size >= 2);
    }
  assert.equal(textured, 2);
}
checkGlb(buildStructureGlbBytes(product), false);
const pending = waitForMeshoptEncoder().then(() => {
  const glb = buildStructureGlbBytes(product);
  assert.deepEqual(glb, buildStructureGlbBytes(product));
  checkGlb(glb, true);
});
globalThis.__ashfoxEngineTestPromises?.push(pending);
