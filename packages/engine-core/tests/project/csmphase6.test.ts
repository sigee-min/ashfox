import assert from 'node:assert/strict';
import * as THREE from 'three';
import type { ThreeCsm } from '../../../../packages/library/sdk/three/core/adapter';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import {
  WORLD_LIGHT_BAKE,
  WORLD_LIGHT_ST_ATTRIBUTE,
} from '../../../../packages/library/sdk/spec/worldManifest';
import {
  createAshfoxWorldAtmosphere,
  createWorldLighting,
} from '../../../../packages/library/sdk/three/adapters/v185';
import {
  computeCsmSplits,
  computeStageEmissiveGain,
} from '../../../../packages/library/sdk/three/core/worldAtmoMath';
import { LIGHT_ACTIVE_RANGE_M } from '../../../../packages/library/sdk/three/core/worldLights';
import type { AshfoxWorldNightLight } from '../../../../packages/library/sdk/three/core/worldTypes';
import { GOLDEN, NIGHT, NOON, baseAtmosphere } from '../support/worldatmo';

const TIERS: readonly LookQualityTier[] = ['mobile', 'balanced', 'high', 'ultra'];
const LIGHT_BAKE_ATTR = WORLD_LIGHT_ST_ATTRIBUTE.toLowerCase();

const compileMaterialShader = (mat: THREE.MeshStandardMaterial) => {
  const shader = {
    uniforms: {} as Record<string, { value: unknown }>,
    vertexShader: '#include <common>\n#include <worldpos_vertex>',
    fragmentShader:
      '#include <common>\n#include <shadowmap_pars_fragment>\n#include <lights_fragment_begin>\n#include <aomap_fragment>\n#include <opaque_fragment>\n#include <fog_fragment>',
  } as Parameters<THREE.Material['onBeforeCompile']>[0];
  mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  return shader;
};

const makeMesh = (name: string, withBake: boolean, shared?: THREE.MeshStandardMaterial) => {
  const geo = new THREE.BoxGeometry(2, 2, 2);
  if (withBake) {
    const count = geo.getAttribute('position').count;
    const data = new Uint8Array(count * 4);
    for (let i = 0; i < count; i += 1) {
      data[i * 4] = 1;
      data[i * 4 + 1] = 30;
    }
    geo.setAttribute(LIGHT_BAKE_ATTR, new THREE.Uint8BufferAttribute(data, 4, false));
  }
  const mat = shared ?? new THREE.MeshStandardMaterial({ name });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = name;
  return mesh;
};

const assertCsmSplits = (): void => {
  for (const amount of [1, 2, 3, 4] as const) {
    for (const far of [12, 96, 145, 180, 220]) {
      const splits: number[] = [];
      computeCsmSplits(amount, 0.25, far, splits);
      assert.equal(splits.length, amount, `amount=${amount} far=${far}`);
      assert.equal(splits[splits.length - 1], 1);
      for (let i = 0; i < splits.length; i += 1) {
        assert.ok(splits[i]! > 0 && splits[i]! <= 1);
        if (i > 0) assert.ok(splits[i]! > splits[i - 1]!, `strictly increasing splits`);
      }
    }
  }
  const bal: number[] = [];
  computeCsmSplits(2, 0.25, 145, bal);
  assert.ok(Math.abs(bal[0]! - 32 / 145) < 1e-6, 'balanced keeps 32m hero split');
};

const assertTierCsmAndPcss = (): void => {
  for (const tier of TIERS) {
    const spec = LOOK_QUALITY_TIERS[tier];
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    const mesh = makeMesh('world_voxel_terrain_pbr', true);
    root.add(mesh);
    scene.add(root);
    const cam = new THREE.PerspectiveCamera(46, 1.5, 0.25, 500);
    const atmo = createAshfoxWorldAtmosphere(scene, undefined, { quality: tier });
    try {
      atmo.attach(root, cam);
      atmo.setEnabled(true);
      const group = scene.getObjectByName('ashfoxWorldAtmosphere')!;
      const lights = group.children.filter(
        (c): c is THREE.DirectionalLight => (c as THREE.DirectionalLight).isDirectionalLight,
      );
      assert.equal(lights.length, spec.csmCascades, `${tier} cascade count`);
      for (const l of lights) {
        assert.equal(l.shadow.mapSize.width, spec.csmMapSize, `${tier} shadowMapSize`);
      }
      const mat = mesh.material as THREE.MeshStandardMaterial;
      const shader = compileMaterialShader(mat);
      const key = mat.customProgramCacheKey();
      const expectPcss = spec.shadowFilter === 'pcss';
      assert.equal(Boolean(mat.defines?.ASHFOX_CSM_PCSS), expectPcss, `${tier} PCSS define`);
      assert.equal(key.includes('|pcss'), expectPcss, `${tier} cacheKey pcss tag`);
      assert.equal(shader.fragmentShader.includes('ashfoxGetCsmShadowPcss'), expectPcss);
      if (expectPcss) {
        const blocker = /#define ASHFOX_PCSS_BLOCKER_TAPS (\d+)/.exec(shader.fragmentShader);
        const filter = /#define ASHFOX_PCSS_FILTER_TAPS (\d+)/.exec(shader.fragmentShader);
        assert.ok(blocker && Number(blocker[1]) <= 16, 'blocker taps <= 16');
        assert.ok(filter && Number(filter[1]) <= 16, 'filter taps <= 16');
      }
      // Verify odd-frame far-cascade throttling across all far cascades (idx >= 1).
      cam.position.set(0, 10, 0);
      cam.updateMatrixWorld(true);
      atmo.update(cam, 0.016); // frame 0: initial
      atmo.update(cam, 0.016); // frame 1: odd -> refresh
      cam.position.x += 0.1;
      cam.updateMatrixWorld(true);
      atmo.update(cam, 0.016); // frame 2: even, tiny move -> skip far cascades
      for (let i = 1; i < lights.length; i += 1) {
        assert.equal(lights[i]!.shadow.needsUpdate, false, `${tier} cascade ${i} skipped`);
      }
      atmo.update(cam, 0.016); // frame 3: odd
      cam.position.x += 1.5;
      cam.updateMatrixWorld(true);
      atmo.update(cam, 0.016); // frame 4: even, move > 0.75m -> refresh all far cascades
      for (let i = 1; i < lights.length; i += 1) {
        assert.equal(lights[i]!.shadow.needsUpdate, true, `${tier} cascade ${i} refreshed`);
      }
    } finally {
      atmo.dispose();
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  }
};

const assertTierPointLights = (): void => {
  const lamps: AshfoxWorldNightLight[] = Array.from({ length: 40 }, (_, i) => ({
    id: `lamp_${i}`,
    sourceKind: 'poi',
    fixture: 'street_lamp',
    position: [i % 2 ? 3 : -3, 3, 6 + i * 1.2],
    color: '#ffc27a',
    radius: 12,
    intensity: 45,
    shadow: true,
    flicker: 0,
  }));
  const cam = new THREE.PerspectiveCamera();
  cam.lookAt(0, 0, 1);
  cam.updateMatrixWorld(true);
  for (const tier of TIERS) {
    const spec = LOOK_QUALITY_TIERS[tier];
    const root = new THREE.Group();
    const lighting = createWorldLighting(
      root,
      { defaultStage: 'night', timeStages: [NIGHT], weatherPresets: [], nightLights: lamps },
      { quality: tier },
    );
    lighting.update(cam, 0.1);
    const active = root
      .getObjectByName('ashfoxWorldLights')!
      .children.filter((c): c is THREE.PointLight => c instanceof THREE.PointLight && c.visible);
    assert.equal(active.length, spec.maxPointLights, `${tier} maxPointLights`);
    assert.equal(
      active.filter((l) => l.castShadow).length,
      spec.shadowedPointLights,
      `${tier} shadowedPointLights`,
    );
    // #317 invariant: 84m activation range remains decoupled from falloff distance.
    assert.equal(LIGHT_ACTIVE_RANGE_M, 84);
    assert.ok(active.every((l) => l.distance < 30));
    lighting.dispose();
  }
};

const assertLightBakeBindingAndCacheKey = (): void => {
  assert.equal(computeStageEmissiveGain('noon', 1), 0);
  assert.equal(computeStageEmissiveGain('night', 1.6), 1.6);
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  root.userData.worldMeta = {
    size: 256,
    worldState: { defaultStage: 'noon', timeStages: [NOON, GOLDEN, NIGHT] },
    atmosphere: baseAtmosphere({ blockLightRgb: [255, 168, 80], nightEmissiveGain: 1.4 }),
  };
  const terrain = makeMesh('world_voxel_terrain_pbr', true);
  const leaf = makeMesh('world_leaf_block', true);
  const structure = makeMesh('structure_wall', true);
  const shared = new THREE.MeshStandardMaterial({ name: 'shared_prop' });
  const unbakedA = makeMesh('prop_plain', false, shared);
  const bakedB = makeMesh('prop_baked', true, shared);
  const unbakedOnly = makeMesh('actor_mesh', false);
  root.add(terrain, leaf, structure, unbakedA, bakedB, unbakedOnly);
  scene.add(root);
  const cam = new THREE.PerspectiveCamera(46, 1.5, 0.25, 500);
  const atmo = createAshfoxWorldAtmosphere(scene, undefined, { quality: 'balanced' });
  try {
    atmo.attach(root, cam);
    atmo.setEnabled(true);
    assert.notEqual(unbakedA.material, bakedB.material);
    for (const m of [unbakedA, unbakedOnly]) {
      const mat = m.material as THREE.MeshStandardMaterial;
      assert.equal(mat.defines?.ASHFOX_HAS_LIGHT_BAKE, undefined);
      assert.equal(mat.customProgramCacheKey().includes('lightbake'), false);
      const shader = compileMaterialShader(mat);
      assert.equal(shader.vertexShader.includes('_light_st'), false);
      assert.equal(shader.fragmentShader.includes('uAshfoxBlockLightGain'), false);
    }
    // Check identical cache key to an isolated unbaked material in a bake-free scene.
    const isoScene = new THREE.Scene();
    const isoRoot = new THREE.Group();
    const isoMesh = makeMesh('actor_mesh', false);
    isoRoot.add(isoMesh);
    isoScene.add(isoRoot);
    const isoAtmo = createAshfoxWorldAtmosphere(isoScene, undefined, { quality: 'balanced' });
    isoAtmo.attach(isoRoot, cam);
    assert.equal(
      (unbakedOnly.material as THREE.MeshStandardMaterial).customProgramCacheKey(),
      (isoMesh.material as THREE.MeshStandardMaterial).customProgramCacheKey(),
      'material without _LIGHT_ST compiles with identical program cache key',
    );
    isoAtmo.dispose();
    isoMesh.geometry.dispose();
    (isoMesh.material as THREE.Material).dispose();
    // Each baked family follows the effective key ratio on already compiled shaders.
    const keyLight = scene
      .getObjectByName('ashfoxWorldAtmosphere')!
      .children.find(
        (obj): obj is THREE.DirectionalLight => (obj as THREE.DirectionalLight).isDirectionalLight,
      )!;
    const noonKey = keyLight.intensity;
    for (const m of [terrain, leaf, structure, bakedB]) {
      const mat = m.material as THREE.MeshStandardMaterial;
      assert.equal(mat.defines?.ASHFOX_HAS_LIGHT_BAKE, 1);
      assert.ok(mat.customProgramCacheKey().includes('|lightbake'));
      const shader = compileMaterialShader(mat);
      assert.ok(shader.vertexShader.includes('attribute vec4 _light_st;'));
      assert.ok(shader.vertexShader.includes('ashfoxTint >> 2'));
      assert.ok(shader.vertexShader.includes('_light_st.y'));
      assert.ok(shader.vertexShader.includes(') / 255.0;'));
      assert.match(
        shader.fragmentShader,
        /material.diffuseColor \*= mix\( vec3\( 1.0 \), ashfoxBakeTint, uAshfoxStageLightScale \);/,
      );
      assert.match(
        shader.fragmentShader,
        /float ashfoxBakeBlock = clamp\( vAshfoxLightBake\.a \* ASHFOX_LIGHT_BAKE_BLOCK_SCALE, 0\.0, 1\.0 \);/,
      );
      assert.match(
        shader.fragmentShader,
        /reflectedLight\.indirectDiffuse \+= diffuseColor\.rgb \* ashfoxBakeBlock \* uAshfoxBlockLightColor \* uAshfoxBlockLightGain;/,
      );
      assert.doesNotMatch(shader.fragmentShader, /totalEmissiveRadiance\s*\+=.*ashfoxBakeBlock/);
      const scale = Number(
        /#define ASHFOX_LIGHT_BAKE_BLOCK_SCALE ([\d.]+)/.exec(shader.fragmentShader)?.[1],
      );
      const fullByte = WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions;
      const lookColor = new THREE.Color().setRGB(1, 168 / 255, 80 / 255, THREE.SRGBColorSpace);
      const whiteAlbedo = new THREE.Color(1, 1, 1);
      const contribution = (albedo: THREE.Color, byte: number) =>
        albedo
          .clone()
          .multiply(shader.uniforms.uAshfoxBlockLightColor!.value as THREE.Color)
          .multiplyScalar(
            Math.min(1, (byte / 255) * scale) *
              Number(shader.uniforms.uAshfoxBlockLightGain!.value),
          );

      assert.equal(shader.uniforms.uAshfoxStageLightScale!.value, 1);
      assert.equal(shader.uniforms.uAshfoxBlockLightGain!.value, 0);
      for (const byte of [fullByte / 2, fullByte]) {
        assert.deepEqual(contribution(whiteAlbedo, byte).toArray(), [0, 0, 0]);
      }

      atmo.setStage(NIGHT);
      const nightScale = keyLight.intensity / noonKey;
      assert.ok(nightScale > 0 && nightScale < 0.2);
      assert.equal(shader.uniforms.uAshfoxStageLightScale!.value, nightScale);
      assert.equal(shader.uniforms.uAshfoxBlockLightGain!.value, 1.4);
      const fullNight = lookColor.clone().multiplyScalar(1.4);
      assert.ok(
        contribution(whiteAlbedo, fullByte)
          .toArray()
          .every((value, i) => value >= 0.8 * fullNight.toArray()[i]!),
        'night block light on white albedo meets the 80% full-value gate',
      );
      const leafAlbedo = new THREE.Color(0.05, 0.25, 0.02);
      for (const albedo of [whiteAlbedo, leafAlbedo]) {
        for (const byte of [0, fullByte / 2, fullByte]) {
          const expected = fullNight
            .clone()
            .multiply(albedo)
            .multiplyScalar(byte / fullByte);
          assert.ok(
            contribution(albedo, byte)
              .toArray()
              .every((value, i) => Math.abs(value - expected.toArray()[i]!) < 1e-6),
          );
        }
      }
      atmo.setStage(NOON);
    }
  } finally {
    atmo.dispose();
    for (const m of [terrain, leaf, structure, unbakedA, bakedB, unbakedOnly]) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
  }
};

const assertCsmMatrices = (): void => {
  const matrices = (light: THREE.DirectionalLight) => {
    light.shadow.updateMatrices(light);
    return [...light.matrixWorld.elements, ...light.shadow.matrix.elements];
  };
  const reference = (csm: ThreeCsm) => {
    csm.update();
    const basis = new THREE.Matrix4().lookAt(
      new THREE.Vector3(),
      csm.lightDirection,
      new THREE.Vector3(0, 1, 0),
    );
    const inverse = basis.clone().invert();
    return csm.lights.map((light) => {
      const { camera, mapSize } = light.shadow;
      const dx = (camera.right - camera.left) / mapSize.width;
      const dy = (camera.top - camera.bottom) / mapSize.height;
      const p = light.position.applyMatrix4(inverse);
      p.set(
        Math.round(p.x / dx) * dx,
        Math.round(p.y / dy) * dy,
        Math.round(p.z / dx) * dx,
      ).applyMatrix4(basis);
      light.target.position.copy(p).add(csm.lightDirection);
      light.updateMatrixWorld();
      light.target.updateMatrixWorld();
      return matrices(light);
    });
  };
  for (const quality of ['mobile', 'balanced', 'high', 'ultra'] as const) {
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial());
    root.add(mesh);
    scene.add(root);
    const camera = new THREE.PerspectiveCamera(46, 16 / 9, 0.25, 1000);
    const atmo = createAshfoxWorldAtmosphere(scene, undefined, { quality });
    try {
      atmo.attach(root, camera);
      atmo.setEnabled(true);
      const csm: ThreeCsm = mesh.material.userData.__ashfoxCsm;
      assert.equal(csm.lights.length, LOOK_QUALITY_TIERS[quality].csmCascades);
      for (const stage of [NOON, GOLDEN, NIGHT]) {
        atmo.setStage(stage);
        for (const x of [-21, 0, 53]) {
          camera.position.set(x, 14, 37);
          camera.lookAt(0, 2, 0);
          camera.fov = 46 + x / 5;
          camera.updateProjectionMatrix();
          atmo.update(camera, 1 / 60);
          const actual = csm.lights.map(matrices);
          const expected = reference(csm);
          for (const [i, values] of actual.entries()) {
            const error = Math.max(...values.map((v, k) => Math.abs(v - expected[i]![k]!)));
            assert.ok(
              error <= 1e-5,
              `${quality} ${stage.stage} cascade ${i} matrix error ${error}`,
            );
          }
        }
      }
    } finally {
      atmo.dispose();
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
  }
};

assertCsmSplits();
assertCsmMatrices();
assertTierCsmAndPcss();
assertTierPointLights();
assertLightBakeBindingAndCacheKey();
console.log('csm phase 6 tiered CSM/PCSS, matrices & light bake tests ok');
