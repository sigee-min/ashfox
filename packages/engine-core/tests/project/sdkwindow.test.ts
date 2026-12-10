import assert from 'node:assert/strict';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { createAshfoxRuntime } from '../../../../library/sdk/three/v185/runtime';
import { getWorldLighting } from '../../../../library/sdk/three/v185/worldLights';
import type { AshfoxWorldManifest } from '../../../../library/sdk/three/v185/worldTypes';
import { disposeGlbTree } from '../../../render-core/src/glbLoad';
import { loadWorldFromManifestUrl } from '../../../render-core/src/worldLoader';

const manifest: AshfoxWorldManifest = {
  schemaVersion: 2,
  id: 'lit_world',
  streaming: true,
  size: 128,
  chunkSize: 64,
  chunksPerAxis: 2,
  seaLevel: 0,
  heightMin: 0,
  heightMax: 32,
  horizonFile: 'world_horizon.glb',
  heightBin: {
    layout: 'column_top_u16',
    samplesPerAxis: 2,
    spacing: 64,
    decodeMin: 0,
    decodeMax: 32,
  },
  chunks: ([0, 1] as const).map((cx) => ({
    cx,
    cz: 0,
    boundsMin: [cx * 64 - 64, 0, -64],
    boundsMax: [cx * 64, 32, 0],
    heightMin: 0,
    heightMax: 32,
  })),
  worldState: {
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [],

    interiorLights: [
      {
        id: 'fire',
        sourceKind: 'building',
        fixture: 'interior',
        position: [0, 1, 0],
        color: '#ffab54',
        radius: 20,
        intensity: 40,
        shadow: true,
      },
    ],
  },
};

const fixtureLoader = async () => {
  const untextured = await new GLTFLoader().parseAsync(
    '{"asset":{"version":"2.0"},"scenes":[{}],"scene":0}',
    '',
  );
  return async (url: string) => {
    const scene = new THREE.Group();
    if (url.includes('/chunks/') || url.startsWith('chunks/')) {
      const material = new THREE.MeshStandardMaterial();
      material.userData.ashfoxWindowGlow = [0.85, 0.3, 0.08];
      const window = new THREE.Mesh(new THREE.BoxGeometry(), material);
      window.name = 'preview_window';
      scene.add(window);
    } else {
      const horizon = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshBasicMaterial());
      horizon.position.x = 96;
      scene.add(horizon);
    }
    return { ...untextured, scene };
  };
};

const testStreamedWindows = async () => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const runtime = createAshfoxRuntime({
    scene,
    manifest: { assets: [] },
    loader: { loadAsync: await fixtureLoader() },
  });
  try {
    const world = await runtime.loadWorld(manifest.id, { manifest, streamSidecars: false });
    world.attachAtmosphere(undefined, camera);
    for (const x of [0, 1]) {
      const chunk = await world.loadChunk(x, 0);
      const mesh = chunk?.root.getObjectByName('preview_window');
      assert.ok(mesh instanceof THREE.Mesh);
      const material = mesh.material;
      assert.ok(material instanceof THREE.MeshStandardMaterial);
      assert.match(material.customProgramCacheKey(), /\|csm\|.*\|aerial$/);
      const shader = { uniforms: {}, vertexShader: '', fragmentShader: '' } as Parameters<
        THREE.Material['onBeforeCompile']
      >[0];
      material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      assert.ok(shader.uniforms.uAerialZenith);
      assert.ok(shader.uniforms.CSM_cascades);
      assert.equal(material.emissive.r, 0.85);
    }
  } finally {
    runtime.dispose();
  }
};

const testLoadedWorldDisposal = async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    String(url).endsWith('.world.json')
      ? new Response(JSON.stringify(manifest))
      : new Response(null, { status: 404 });
  try {
    const loadGlb = await fixtureLoader();
    for (let i = 0; i < 2; i += 1) {
      const { scene } = await loadWorldFromManifestUrl('https://example.test/lit.world.json', {
        camera: new THREE.PerspectiveCamera(),
        loadGlb,
      });
      const light = scene
        .getObjectsByProperty('type', 'PointLight')
        .find(
          (point): point is THREE.PointLight =>
            point instanceof THREE.PointLight && point.castShadow,
        );
      assert.ok(light);
      let disposed = 0;
      light.shadow.map = new THREE.WebGLRenderTarget(2, 2);
      light.shadow.map.addEventListener('dispose', () => {
        disposed += 1;
      });
      disposeGlbTree(scene);
      assert.equal(disposed, 1);
      assert.equal(getWorldLighting(scene), undefined);
      assert.equal(scene.getObjectsByProperty('type', 'PointLight').length, 0);
      disposeGlbTree(scene);
      assert.equal(disposed, 1);
    }
  } finally {
    globalThis.fetch = oldFetch;
  }
};

const run = async () => {
  await testStreamedWindows();
  await testLoadedWorldDisposal();
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
