import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_ATMO_TUNING } from '../../../../library/sdk/spec/atmo';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../library/sdk/spec/look';
import {
  WORLD_LIGHT_BAKE,
  WORLD_LIGHT_BAKE_ATTRIBUTE,
} from '../../../../library/sdk/spec/worldManifest';
import {
  createAshfoxWorldAtmosphere,
  createWorldLighting,
} from '../../../../library/sdk/three/adapters/v185';
import {
  computeCsmSplits,
  computeStageEmissiveGain,
} from '../../../../library/sdk/three/core/worldAtmoMath';
import { LIGHT_ACTIVE_RANGE_M } from '../../../../library/sdk/three/core/worldLights';
import type { AshfoxWorldNightLight } from '../../../../library/sdk/three/core/worldTypes';
import { GOLDEN, NIGHT, NOON, baseAtmosphere } from '../support/worldatmo';

const TIERS: readonly LookQualityTier[] = ['mobile', 'balanced', 'high', 'ultra'];
const LIGHT_BAKE_ATTR = WORLD_LIGHT_BAKE_ATTRIBUTE.toLowerCase();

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
      data[i * 4 + 3] = 30;
    }
    geo.setAttribute(LIGHT_BAKE_ATTR, new THREE.Uint8BufferAttribute(data, 4, true));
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
        assert.match(THREE.ShaderChunk.lights_fragment_begin, /ASHFOX_CSM_PCSS/);
        for (const line of THREE.ShaderChunk.lights_fragment_begin.split('\n')) {
          if (
            line.includes('ASHFOX_CSM_PCSS') ||
            line.includes('#endif') ||
            line.includes('#else')
          ) {
            assert.match(line, /^\s*#/, `preprocessor directive must start its line: ${line}`);
          }
        }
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
      assert.equal(shader.vertexShader.includes('_light_bake'), false);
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
      'material without _LIGHT_BAKE compiles with identical program cache key',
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
      assert.ok(shader.vertexShader.includes('attribute vec4 _light_bake;'));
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
        /totalEmissiveRadiance \+= ashfoxBakeBlock \* uAshfoxBlockLightColor \* uAshfoxBlockLightGain;/,
      );
      assert.equal(
        shader.fragmentShader.includes('material.diffuseColor * ashfoxBakeBlock'),
        false,
        'block light emissive must not multiply by receiver albedo',
      );
      assert.equal(
        shader.fragmentShader.includes('uAshfoxBlockLightGain * uAshfoxStageLightScale'),
        false,
        'block light emissive must not multiply by solar key scale',
      );
      const scale = Number(
        /#define ASHFOX_LIGHT_BAKE_BLOCK_SCALE ([\d.]+)/.exec(shader.fragmentShader)?.[1],
      );
      const fullByte = WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions;
      const lookColor = new THREE.Color().setRGB(1, 168 / 255, 80 / 255, THREE.SRGBColorSpace);
      const receiverAlbedos =
        m === leaf
          ? [new THREE.Color(0.05, 0.25, 0.02), new THREE.Color(0, 0, 0)]
          : [new THREE.Color(1, 1, 1), new THREE.Color(0.04, 0.04, 0.04)];
      const contribution = (byte: number) =>
        (shader.uniforms.uAshfoxBlockLightColor!.value as THREE.Color)
          .clone()
          .multiplyScalar(
            Math.min(1, (byte / 255) * scale) *
              Number(shader.uniforms.uAshfoxBlockLightGain!.value),
          );
      for (const albedo of receiverAlbedos) {
        mat.color.copy(albedo);
        assert.equal(shader.uniforms.uAshfoxStageLightScale!.value, 1);
        assert.equal(shader.uniforms.uAshfoxBlockLightGain!.value, 0, 'noon emissive gain is 0');
        for (const byte of [fullByte / 2, fullByte])
          assert.deepEqual(contribution(byte).toArray(), [0, 0, 0]);
        atmo.setStage(NIGHT);
        const nightScale = keyLight.intensity / noonKey;
        assert.ok(nightScale > 0 && nightScale < 0.2);
        assert.equal(shader.uniforms.uAshfoxStageLightScale!.value, nightScale);
        assert.equal(shader.uniforms.uAshfoxBlockLightGain!.value, 1.4);
        const fullNight = lookColor.clone().multiplyScalar(1.4);
        assert.ok(
          contribution(fullByte)
            .toArray()
            .every((value, i) => value >= 0.8 * fullNight.toArray()[i]!),
          'night max block light meets >= 80% full-value gate regardless of receiver albedo',
        );
        for (const byte of [fullByte / 2, fullByte]) {
          const expected = lookColor.clone().multiplyScalar((byte / fullByte) * 1.4);
          assert.ok(
            contribution(byte)
              .toArray()
              .every((value, i) => Math.abs(value - expected.toArray()[i]!) < 1e-6),
          );
        }
        atmo.setStage(NOON);
      }
    }
  } finally {
    atmo.dispose();
    for (const m of [terrain, leaf, structure, unbakedA, bakedB, unbakedOnly]) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
  }
};

const assertSsotCleanup = (): void => {
  for (const deleted of [
    'csmCascades',
    'csmMaxFar',
    'csmLightFar',
    'csmLightMargin',
    'csmShadowMapSize',
    'csmShadowBias',
    'csmShadowNormalBias',
    'csmShadowRadius',
    'sunDayIntensity',
    'sunNightIntensity',
    'hemiDayIntensity',
    'hemiNightIntensity',
    'sceneEnvIntensity',
    'envMapIntensityTerrain',
    'envMapIntensityDefault',
  ]) {
    assert.equal(deleted in WORLD_ATMO_TUNING, false, `WORLD_ATMO_TUNING deleted ${deleted}`);
  }
};

assertCsmSplits();
assertTierCsmAndPcss();
assertTierPointLights();
assertLightBakeBindingAndCacheKey();
assertSsotCleanup();
console.log('csm phase 6 tiered CSM/PCSS, light bake & SSOT tests ok');
