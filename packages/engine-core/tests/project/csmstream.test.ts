import assert from 'node:assert/strict';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../library/sdk/spec/look';
import { WORLD_LIGHT_BAKE_ATTRIBUTE } from '../../../../library/sdk/spec/worldManifest';
import {
  createAshfoxRuntime,
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
  createAshfoxPlanarWaterController,
  createWorldLighting,
} from '../../../../library/sdk/three/adapters/v185';
import type { ThreeCsm } from '../../../../library/sdk/three/core/adapter';
import { computeExposureFromEv } from '../../../../library/sdk/three/core/worldAtmoMath';
import type {
  AshfoxWorldManifest,
  AshfoxWorldNightLight,
  AshfoxWorldLoadOptions,
  AshfoxWorldTimeStage,
} from '../../../../library/sdk/three/core/worldTypes';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';
import { mockRenderer, renderShadowDraws, targetBytes } from '../support/csmrenderer';

const noon: AshfoxWorldTimeStage = {
  stage: 'noon',
  sunElevationDeg: 48,
  sunAzimuthDeg: 210,
  skyColor: '#3f78c8',
  horizonColor: '#cfe4f7',
  fogColor: '#cfe4f7',
  fogDensity: 0.0012,
  ambientRgb: [0.86, 0.9, 0.98],
};
const golden = { ...noon, stage: 'golden_hour', sunElevationDeg: 16 };
const night = { ...noon, stage: 'night', sunElevationDeg: -14 };
const lamps: AshfoxWorldNightLight[] = Array.from({ length: 40 }, (_, i) => ({
  id: `lamp_${i}`,
  sourceKind: 'poi',
  fixture: 'street_lamp',
  position: [i % 2 ? 3 : -3, 3, 6 + i * 1.2],
  color: '#ffc27a',
  radius: 12,
  intensity: 45,
  shadow: true,
}));
const manifest: AshfoxWorldManifest = {
  ...WORLD_WIRE_FIXTURE,
  id: 'csm_stream',
  size: 192,
  chunkSize: 64,
  chunksPerAxis: 3,
  horizonFile: 'horizon.glb',
  chunks: [0, 1, 2].map((cx) => ({
    cx,
    cz: 0,
    boundsMin: [cx * 64 - 96, 0, -96],
    boundsMax: [cx * 64 - 32, 16, -32],
    heightMin: 0,
    heightMax: 16,
  })),
  worldState: {
    defaultStage: 'golden_hour',
    timeStages: [noon, golden, night],
    weatherPresets: [],
    nightLights: lamps,
    atmosphereProfile: 'modern_urban',
    maxPointLights: 32,
  },
  atmosphere: {
    preset: 'golden_hour',
    sunElevationDeg: 16,
    sunAzimuthDeg: 210,
    sunKeyRgb: [1.08, 0.837, 0.449],
    skyBounceRgb: [0.28, 0.4, 0.64],
    groundBounceRgb: [138, 111, 79],
    fogColor: '#cfe4f7',
    fogDensity: 0.0012,
    fogHeightFalloff: 0.01,
    clouds: { altitude: 220, coverage: 0.32 },
    alpenglow: 0.25,
    mieHalo: 0.34,
    exposureEv: -0.5,
    blockLightRgb: [255, 194, 122],
    nightEmissiveGain: 1,
  },
};

const makeLoader = async () => {
  const empty = await new GLTFLoader().parseAsync(
    '{"asset":{"version":"2.0"},"scenes":[{}],"scene":0}',
    '',
  );
  return {
    loadAsync: async (url: string) => {
      const scene = new THREE.Group();
      if (url.startsWith('chunks/')) {
        const geometry = new THREE.BoxGeometry();
        if (!url.includes('c_0_0')) {
          geometry.setAttribute(
            WORLD_LIGHT_BAKE_ATTRIBUTE.toLowerCase(),
            new THREE.Uint8BufferAttribute(
              new Uint8Array(geometry.attributes.position!.count * 4),
              4,
              true,
            ),
          );
        }
        const mesh = new THREE.Mesh(
          geometry,
          new THREE.MeshStandardMaterial({
            name: 'shared_prop',
            map: new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1),
          }),
        );
        mesh.name = 'prop';
        scene.add(mesh);
      } else {
        scene.add(new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshBasicMaterial()));
      }
      return { ...empty, scene };
    },
  };
};

function pointLights(root: THREE.Object3D): THREE.PointLight[] {
  return root
    .getObjectByName('ashfoxWorldLights')!
    .children.filter((obj): obj is THREE.PointLight => obj instanceof THREE.PointLight);
}

const assertLoadBudgets = async (): Promise<void> => {
  const cases: readonly {
    readonly runtimeQuality?: LookQualityTier;
    readonly options: AshfoxWorldLoadOptions;
    readonly cap?: number;
    readonly shadows?: number;
    readonly tier: LookQualityTier;
  }[] = [
    { options: {}, tier: 'balanced' },
    {
      options: {
        manifest: {
          ...manifest,
          worldState: { ...manifest.worldState!, maxPointLights: undefined },
        },
      },
      tier: 'balanced',
    },
    {
      options: {
        manifest: { ...manifest, worldState: { ...manifest.worldState!, maxPointLights: 5 } },
        quality: 'high',
      },
      cap: 5,
      tier: 'high',
    },
    {
      runtimeQuality: 'mobile',
      options: { lighting: { maxLights: 32, shadowLights: 2 } },
      tier: 'mobile',
    },
    {
      runtimeQuality: 'high',
      options: { quality: 'mobile', lighting: { maxLights: 32, shadowLights: 2 } },
      tier: 'mobile',
    },
    {
      options: { quality: 'ultra', lighting: { maxLights: 3, shadowLights: 0 } },
      cap: 3,
      shadows: 0,
      tier: 'ultra',
    },
  ];
  const conflicting = { quality: 'ultra' as const, maxLights: 32, shadowLights: 2 as const };
  for (const { runtimeQuality, options, cap, shadows, tier } of [
    ...cases,
    {
      options: { quality: 'mobile' as const, lighting: conflicting },
      cap: undefined,
      shadows: undefined,
      tier: 'mobile' as const,
    },
  ]) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    camera.lookAt(0, 0, 1);
    const runtime = createAshfoxRuntime({
      scene,
      camera,
      loader: await makeLoader(),
      quality: runtimeQuality,
    });
    try {
      const world = await runtime.loadWorld(manifest.id, {
        manifest,
        streamSidecars: false,
        ...options,
      });
      world.attachAtmosphere(undefined, camera);
      world.setTimeStage('night');
      world.update(0.1, camera);
      const slots = pointLights(world.root);
      const spec = LOOK_QUALITY_TIERS[tier];
      const count = cap ?? spec.maxPointLights;
      assert.equal(slots.length, count);
      assert.equal(slots.filter((light) => light.visible).length, count);
      const shadowed = slots.filter((light) => light.castShadow);
      assert.equal(shadowed.length, shadows ?? spec.shadowedPointLights);
      const cascades = scene
        .getObjectByName('ashfoxWorldAtmosphere')!
        .children.filter((obj): obj is THREE.DirectionalLight =>
          Boolean((obj as THREE.DirectionalLight).isDirectionalLight),
        );
      assert.equal(cascades.length, spec.csmCascades);
    } finally {
      runtime.dispose();
    }
  }
};

const assertDefaultPostExposure = async (): Promise<void> => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const { renderer, exposures } = mockRenderer(scene);
  const runtime = createAshfoxRuntime({ scene, camera, renderer, loader: await makeLoader() });
  try {
    const world = await runtime.loadWorld(manifest.id, { manifest, streamSidecars: false });
    assert.equal(world.post?.isEnabled(), true);
    for (const [stage, ev] of [
      ['golden_hour', -0.5],
      ['noon', 0],
      ['golden_hour', -0.5],
    ] as const) {
      world.setTimeStage(stage);
      for (let frame = 0; frame < 2; frame++) {
        assert.equal(world.render(camera), true);
        assert.equal(exposures.at(-1), computeExposureFromEv(ev));
        assert.equal(renderer.toneMappingExposure, exposures.at(-1));
      }
    }
    world.atmosphere!.setSkyExposure(1.7);
    world.setTimeStage('night');
    assert.equal(world.render(camera), true);
    assert.equal(exposures.at(-1), 1.7);
    assert.equal(renderer.toneMappingExposure, 1.7);
    world.dispose();
    assert.equal(renderer.toneMappingExposure, 1);
  } finally {
    runtime.dispose();
  }
};

const assertStreamVariants = async (): Promise<void> => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const runtime = createAshfoxRuntime({ scene, camera, loader: await makeLoader() });
  let textureDisposals = 0;
  try {
    const world = await runtime.loadWorld(manifest.id, { manifest, streamSidecars: false });
    world.attachAtmosphere(undefined, camera);
    const load = async (cx: number) => {
      const chunk = await world.loadChunk(cx, 0);
      const mesh = chunk?.root.getObjectByName('prop');
      assert.ok(mesh instanceof THREE.Mesh && mesh.material instanceof THREE.MeshStandardMaterial);
      return mesh.material as THREE.MeshStandardMaterial;
    };
    const source = await load(0);
    // This texture belongs to the source template, not any of its baked material variants.
    const texture = source.map!;
    assert.ok(texture);
    texture.addEventListener('dispose', () => {
      textureDisposals++;
    });
    const csm = source.userData.__ashfoxCsm as ThreeCsm;
    const baseline = csm.shaders.size;
    assert.ok(csm.shaders.has(source));
    let previous: THREE.Material | undefined;
    for (let cycle = 0; cycle < 4; cycle++) {
      const first = await load(1);
      const second = await load(2);
      assert.notEqual(first, source);
      assert.notEqual(first, previous);
      assert.equal(first, second, 'opposite flags reuse one clone across chunk commits');
      assert.equal(first.map, texture);
      assert.equal(first.defines?.ASHFOX_HAS_LIGHT_BAKE, 1);
      assert.equal(source.defines?.ASHFOX_HAS_LIGHT_BAKE, undefined);
      assert.equal(csm.shaders.size, baseline + 1);
      assert.ok(csm.shaders.has(first));
      first.onBeforeCompile(
        { uniforms: {}, vertexShader: '', fragmentShader: '' } as Parameters<
          THREE.Material['onBeforeCompile']
        >[0],
        {} as THREE.WebGLRenderer,
      );
      assert.ok(csm.shaders.get(first), 'compiled uniforms are registered');
      const loaded = world.getLoadedChunks().find((chunk) => chunk.cx === 2)!;
      world.atmosphere!.prepareRoot(loaded.root);
      assert.equal((loaded.root.getObjectByName('prop') as THREE.Mesh).material, first);
      assert.equal(csm.shaders.size, baseline + 1);
      let disposals = 0;
      first.addEventListener('dispose', () => disposals++);
      assert.equal(world.unloadChunk(1, 0), true);
      assert.equal(disposals, 0);
      assert.ok(csm.shaders.has(first));
      assert.equal(world.unloadChunk(2, 0), true);
      assert.equal(disposals, 1);
      assert.equal(csm.shaders.size, baseline);
      assert.equal(csm.shaders.has(first), false);
      assert.equal(textureDisposals, 0);
      previous = first;
    }
    const final = await load(1);
    let disposed = 0;
    final.addEventListener('dispose', () => disposed++);
    world.dispose();
    assert.equal(disposed, 1, 'world disposal releases the remaining variant');
    assert.equal(csm.shaders.size, 0);
    // Invalidation releases retired templates on the next microtask.
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(textureDisposals, 1, 'source template releases its texture');
  } finally {
    runtime.dispose();
  }
};

function assertTierMemoryAndDraws(): void {
  const budgets = { mobile: 48, balanced: 96, high: 160, ultra: 256 };
  const mib = 1024 * 1024;
  for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS) as [
    LookQualityTier,
    (typeof LOOK_QUALITY_TIERS)[LookQualityTier],
  ][]) {
    const faceBudget = spec.pointShadowFacesPerFrame;
    for (const [width, height] of [
      [1920, 1080],
      [2560, 1440],
    ]) {
      const scene = new THREE.Scene();
      const root = new THREE.Group();
      scene.add(root);
      const camera = new THREE.PerspectiveCamera(46, width! / height!, 0.25, 500);
      camera.position.set(0, 5, 20);
      camera.lookAt(0, 0, 0);
      const casters = [0, 1].map((i) => {
        // Both selected lamps lie within both caster bounds; all budgeted faces submit
        // both draws, preserving the worst-case fixture rather than relying on culling.
        const geometry = new THREE.BoxGeometry(12, 12, 12);
        const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
        mesh.position.set(i * 2, 3, 20);
        mesh.frustumCulled = false;
        root.add(mesh);
        return mesh;
      });
      const water = new THREE.Mesh(
        new THREE.PlaneGeometry(10, 10).rotateX(-Math.PI / 2),
        new THREE.ShaderMaterial({
          uniforms: {
            uSceneColorMap: { value: null },
            uSceneDepthMap: { value: null },
            uHasSceneDepth: { value: 0 },
            uPlanarReflMap: { value: null },
            uHasPlanarRefl: { value: 0 },
            uReflMatrix: { value: new THREE.Matrix4() },
            uWaterY: { value: 0 },
          },
        }),
      );
      water.name = 'world_water';
      scene.add(water);
      const meshes = new Set([water]);
      const mats = new Set([water.material]);
      scene.userData.__ashfoxWaterPostRegistry = { meshes, mats };
      const planar = createAshfoxPlanarWaterController();
      planar.refreshMeshes(meshes, 0);
      const { renderer, targets, draws, cubeClears, depthBlits, pointDraws } = mockRenderer(
        scene,
        Math.round(width! * spec.renderScale),
        Math.round(height! * spec.renderScale),
      );
      const lighting = createWorldLighting(
        root,
        { ...manifest.worldState!, defaultStage: 'night' },
        { quality: tier },
      );
      const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: tier });
      const post = createAshfoxWorldPost(renderer, scene);
      try {
        atmo.attach(root, camera);
        atmo.setEnabled(true);
        atmo.update(camera, 0.1);
        const bakedDraws = draws();
        const pmremBytes = [...targets].reduce((sum, rt) => sum + targetBytes(rt), 0);
        assert.equal(pmremBytes, 8 * 768 * 1024, 'only the depthless PMREM atlas remains live');
        renderShadowDraws(renderer, scene, camera);
        const shadowDraws = draws() - bakedDraws;
        assert.equal(shadowDraws, casters.length * (spec.csmCascades + faceBudget));
        assert.equal(cubeClears.length, 6 * spec.shadowedPointLights + faceBudget);
        assert.equal(depthBlits.length, faceBudget);
        assert.equal(pointDraws(), casters.length * faceBudget);
        planar.renderReflection(renderer, scene, camera, mats, meshes);
        post.setEnabled(true);
        assert.equal(post.render(camera), true);
        assert.equal(
          draws() - bakedDraws - shadowDraws,
          8,
          'full fixture scene, water, reflection and composite',
        );
        // main has two CSM cascades and two point-shadow slots. The fixture has
        // two scene casters, sky, water, reflection and fullscreen composite.
        const mainDraws = casters.length * (2 + 6 * 2) + 8;
        assert.ok(draws() - bakedDraws <= mainDraws + casters.length * (spec.csmCascades - 2));
        const totalBytes = [...targets].reduce((sum, rt) => sum + targetBytes(rt), 0);
        const w = Math.round(width! * spec.renderScale);
        const h = Math.round(height! * spec.renderScale);
        // Phase 6 keeps the existing scene and refraction HDR targets and capped planar reflection.
        // Each shadowed point light allocates a static + composite R8/D24 cube (2 * 5 B/px).
        const expected =
          pmremBytes +
          24 * w * h +
          12 * 512 * 288 +
          8 * spec.csmCascades * spec.csmMapSize ** 2 +
          2 * 5 * 6 * spec.shadowedPointLights * 256 ** 2;
        assert.equal(totalBytes, expected, `${tier} ${width}x${height} allocated bytes`);
        if (width === (tier === 'ultra' ? 2560 : 1920)) {
          assert.ok(totalBytes <= budgets[tier] * mib, `${tier} target budget (#686)`);
        }
        console.log(
          `${tier} ${width}x${height}: ${(totalBytes / mib).toFixed(2)} MiB, ${draws() - bakedDraws} draws (${shadowDraws} shadow)`,
        );
        const slots = pointLights(root);
        const previouslyShadowed = slots.filter((light) => light.castShadow);
        if (faceBudget > 0 && faceBudget < 6) {
          assert.ok(
            previouslyShadowed.every(
              (light) => light.shadow.intensity === 0 && light.intensity > 0,
            ),
            'incomplete initial cubes hide shadow without dimming scheduled lamps',
          );
        }
        // Initial cubes drain within four frames; fade finishes over the next clean frames.
        for (let frame = 1; frame <= 6; frame++) {
          atmo.update(camera, 1 / 60);
          const beforeRefresh = draws();
          const beforePoint = pointDraws();
          const beforeClear = cubeClears.length;
          const beforeBlits = depthBlits.length;
          renderShadowDraws(renderer, scene, camera);
          const cascadeDraws = spec.csmCascades === 1 || frame % 2 === 1 ? spec.csmCascades : 1;
          const remaining = Math.max(0, 6 * spec.shadowedPointLights - frame * faceBudget);
          const serviced = Math.min(remaining, faceBudget);
          assert.equal(cubeClears.length - beforeClear, serviced);
          assert.equal(depthBlits.length - beforeBlits, serviced);
          assert.equal(pointDraws() - beforePoint, casters.length * serviced);
          assert.equal(draws() - beforeRefresh, casters.length * (cascadeDraws + serviced));
        }
        assert.ok(
          previouslyShadowed.every(
            (light) => light.shadow.intensity === 1 && !light.shadow.needsUpdate,
          ),
        );
        camera.position.z = 25;
        camera.lookAt(0, 0, 0);
        atmo.update(camera, 0.1);
        if (spec.shadowedPointLights)
          assert.ok(previouslyShadowed.some((light) => !light.castShadow));
        renderShadowDraws(renderer, scene, camera);
        assert.equal(slots.filter((light) => light.shadow.map).length, spec.shadowedPointLights);
        const movedBytes = [...targets].reduce((sum, rt) => sum + targetBytes(rt), 0);
        assert.equal(movedBytes, totalBytes);
      } finally {
        post.dispose();
        planar.dispose(scene);
        atmo.dispose();
        lighting.dispose();
        for (const obj of [...casters, water]) {
          obj.geometry.dispose();
          obj.material.dispose();
        }
      }
      assert.equal(targets.size, 0, 'frame and shadow targets released on disposal');
    }
  }
}

const pending = (async () => {
  await assertLoadBudgets();
  await assertDefaultPostExposure();
  await assertStreamVariants();
  assertTierMemoryAndDraws();
})();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (bucket) bucket.push(pending);
else
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
