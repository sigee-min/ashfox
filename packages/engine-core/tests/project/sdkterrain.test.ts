import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../library/sdk/spec/look';
import { bindWorldRootPom } from '../../../../library/sdk/three/adapters/v185';
import { deduplicateWorldMaterials } from '../../../../library/sdk/three/core/worldFlora';
import { requireArrayBinding } from '../../../../scripts/tests/terrainArray';

for (const quality of Object.keys(LOOK_QUALITY_TIERS) as LookQualityTier[]) {
  const world = new THREE.Group();
  const atlas = new THREE.DataTexture(new Uint8Array(2 * 4).fill(128), 2, 1);
  atlas.repeat.set(0, 0);
  const geometry = new THREE.PlaneGeometry();
  const chunks = ['c_2_2', 'c_3_2'].map((name) => {
    const chunk = new THREE.LOD();
    for (const lod of [0, 1, 2]) {
      const material = new THREE.MeshStandardMaterial({ name: 'world_terrain', map: atlas });
      material.userData.ashfoxTerrainArray = {
        cols: 2,
        tilePx: 1,
        layerCount: 2,
        uvScale: 1,
        pomDepthM: [0.03, 0.03],
      };
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `${name}_LOD${lod}`;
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
      const shader = {
        ...THREE.ShaderLib.physical,
        uniforms: {},
      } as THREE.WebGLProgramParametersWithUniforms;
      object.material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      requireArrayBinding(shader, `${object.name} (${quality})`);
    }
  }
}
