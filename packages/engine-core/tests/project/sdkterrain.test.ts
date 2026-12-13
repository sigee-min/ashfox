import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { updateWorldPomQuality } from '../../../library/sdk/three/core/worldPomTier';
import { bindWorldRootPom } from '../../../../packages/library/sdk/three/adapters/v185';
import {
  deduplicateWorldMaterials,
  initPartTextures,
} from '../../../../packages/library/sdk/three/core/worldFlora';
import { requireArrayBinding } from '../../../../scripts/tests/terrainArray';

const terrainArray = {
  cols: 2,
  tilePx: 1,
  layerCount: 2,
  uvScale: 1,
  pomDepthM: [0.03, 0.03],
};

function makeTerrainAtlas(): THREE.DataTexture {
  const atlas = new THREE.DataTexture(new Uint8Array(2 * 4).fill(128), 2, 1);
  atlas.repeat.set(0, 0);
  return atlas;
}

for (const quality of Object.keys(LOOK_QUALITY_TIERS) as LookQualityTier[]) {
  const world = new THREE.Group();
  const atlas = makeTerrainAtlas();
  const geometry = new THREE.PlaneGeometry();
  const authored = new THREE.MeshPhysicalMaterial({
    name: 'world_terrain',
    map: atlas,
    clearcoat: 0.8,
    ior: 1.8,
    specularIntensity: 0.35,
  });
  const chunks = ['c_2_2', 'c_3_2'].map((name) => {
    const chunk = new THREE.LOD();
    for (const lod of [0, 1, 2]) {
      const material =
        name === 'c_3_2' && lod === 0
          ? authored
          : new THREE.MeshStandardMaterial({ name: 'world_terrain', map: atlas });
      material.userData.ashfoxTerrainArray = terrainArray;
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `${name}_LOD${lod}`;
      mesh.userData.ashfoxTier = lod;
      mesh.visible = lod === 0;
      chunk.addLevel(mesh, lod * 32);
    }
    bindWorldRootPom(chunk, world, { quality });
    deduplicateWorldMaterials(chunk, world);
    world.add(chunk);
    return chunk;
  });

  for (const chunk of chunks) {
    for (const { object } of chunk.levels) {
      assert.ok(object instanceof THREE.Mesh);
      assert.ok(object.material instanceof THREE.MeshPhysicalMaterial);
      assert.equal(object.material.clearcoat, 0);
      assert.ok(object.material.defines && Object.hasOwn(object.material.defines, 'PHYSICAL'));
      if (object.name === 'c_3_2_LOD0') {
        assert.equal(object.material, authored);
        assert.equal(object.material.ior, 1.8);
        assert.equal(object.material.specularIntensity, 0.35);
      }
      const shader = {
        ...THREE.ShaderLib.physical,
        uniforms: {},
      } as THREE.WebGLProgramParametersWithUniforms;
      object.material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      requireArrayBinding(shader, `${object.name} (${quality})`);
      assert.match(
        shader.fragmentShader,
        /#include <lights_physical_fragment>\s+\/\/[^\n]+\nif \(ashfoxVaries\) \{[\s\S]*?material\.specularF90 = 1\.0;[\s\S]*?\n\}/,
      );
    }
  }
}

for (const [first, second] of [
  [0, 1],
  [1, 0],
] as const) {
  const world = new THREE.Group();
  const geometry = new THREE.PlaneGeometry();
  const params = { name: 'world_terrain', map: makeTerrainAtlas() };
  const transmission = 0.65;
  const materials = [
    new THREE.MeshStandardMaterial(params),
    new THREE.MeshPhysicalMaterial({ ...params, transmission }),
  ] as const;

  const order = first === 0 ? 'standard first' : 'authored first';
  for (const index of [first, second]) {
    const material = materials[index];
    material.userData.ashfoxTerrainArray = terrainArray;
    const mesh = new THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>(
      geometry,
      material,
    );
    mesh.name = `c_${index}_0_LOD0`;
    mesh.userData.ashfoxTier = 0;
    const chunk = new THREE.LOD().addLevel(mesh, 0);

    bindWorldRootPom(chunk, world);
    const upgraded = mesh.material;
    assert.ok(upgraded instanceof THREE.MeshPhysicalMaterial);
    if (index === 1) assert.equal(upgraded, materials[1]);
    deduplicateWorldMaterials(chunk, world);
    world.add(chunk);

    assert.ok(mesh.material === upgraded, `${mesh.name} must retain its material (${order})`);
    assert.equal(upgraded.transmission, index === 0 ? 0 : transmission, order);
  }
}

{
  const world = new THREE.Group();
  const geometry = new THREE.PlaneGeometry();
  const bitmap = {
    width: 1,
    height: 1,
    close() {
      this.width = 0;
      this.height = 0;
    },
  };
  const original = new THREE.Texture(bitmap);
  original.offset.set(0.25, 0.5);
  const duplicate = original.clone();
  assert.notEqual(duplicate, original);
  assert.equal(duplicate.source, original.source);

  let disposed = 0;
  duplicate.addEventListener('dispose', () => disposed++);
  const first = new THREE.MeshPhysicalMaterial({
    name: 'glass',
    transmission: 1,
    transmissionMap: original,
  });
  const second = first.clone();
  second.transmissionMap = duplicate;
  for (const material of [first, second]) {
    const chunk = new THREE.Mesh(geometry, material);
    deduplicateWorldMaterials(chunk, world);
    world.add(chunk);
    assert.equal(chunk.material, first);
  }

  assert.equal(disposed, 1);
  const uploads: THREE.Texture[] = [];
  const renderer = {
    initTexture(texture: THREE.Texture) {
      assert.equal(texture.image, bitmap);
      assert.equal(bitmap.width, 1, 'the shared bitmap must remain open for upload');
      assert.equal(bitmap.height, 1);
      uploads.push(texture);
    },
  } as THREE.WebGLRenderer;
  initPartTextures(world, renderer, world);
  assert.deepEqual(uploads, [original]);
}

{
  const atlas = makeTerrainAtlas();
  const material = new THREE.MeshPhysicalMaterial({ map: atlas, roughnessMap: atlas });
  material.userData.ashfoxTerrainArray = terrainArray;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), material);
  bindWorldRootPom(mesh, mesh, { quality: 'mobile' });
  const original = material.customProgramCacheKey();
  for (const tier of ['high', 'mobile'] as const) {
    updateWorldPomQuality(mesh, tier);
    assert.equal(material.customProgramCacheKey() === original, tier === 'mobile');
    const shader = {
      ...THREE.ShaderLib.physical,
      uniforms: {},
    } as THREE.WebGLProgramParametersWithUniforms;
    material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    assert.ok(
      shader.fragmentShader.includes(
        '#define ASHFOX_POM_STEPS ' + LOOK_QUALITY_TIERS[tier].pomSteps + '\n',
      ),
    );
  }
  material.dispose();
  const version = material.version;
  updateWorldPomQuality(mesh, 'high');
  assert.equal(material.version, version);
  for (const texture of mesh.userData.__ashfoxArrCache.values()) texture.dispose();
  mesh.geometry.dispose();
  atlas.dispose();
}
