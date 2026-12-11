import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import { LOOK_QUALITY_TIERS } from '../../../../library/sdk/spec/look';
import { WORLD_GRADE_FRAGMENT_GLSL, WORLD_WATER_TUNING } from '../../src/exports/worldSdk';
import {
  buildChunkLodGroup,
  createAshfoxPlanarWaterController,
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
  mountAshfoxWorldWater as mountWorldWater,
} from '../../../../library/sdk/three/adapters/v185';
import { createLodController } from '../../../render-core/src/lodController';
import { loadWorldFromManifestUrl } from '../../../render-core/src/worldLoader';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const assertTuningAndZeroComposer = (): void => {
  assert.equal(LOOK_QUALITY_TIERS.mobile.csmCascades, 1);
  assert.equal(LOOK_QUALITY_TIERS.mobile.csmMapSize, 1024);
  assert.equal(LOOK_QUALITY_TIERS.mobile.csmMaxFar, 96);
  assert.equal(LOOK_QUALITY_TIERS.mobile.shadowFilter, 'pcf');
  assert.equal(LOOK_QUALITY_TIERS.balanced.csmCascades, 2);
  assert.equal(LOOK_QUALITY_TIERS.balanced.csmMapSize, 1024);
  assert.equal(LOOK_QUALITY_TIERS.balanced.csmMaxFar, 145);
  assert.equal(LOOK_QUALITY_TIERS.balanced.shadowFilter, 'pcf');
  assert.equal(LOOK_QUALITY_TIERS.high.csmCascades, 3);
  assert.equal(LOOK_QUALITY_TIERS.high.csmMapSize, 2048);
  assert.equal(LOOK_QUALITY_TIERS.high.csmMaxFar, 180);
  assert.equal(LOOK_QUALITY_TIERS.high.shadowFilter, 'pcss');
  assert.equal(LOOK_QUALITY_TIERS.ultra.csmCascades, 4);
  assert.equal(LOOK_QUALITY_TIERS.ultra.csmMapSize, 2048);
  assert.equal(LOOK_QUALITY_TIERS.ultra.csmMaxFar, 220);
  assert.equal(LOOK_QUALITY_TIERS.ultra.shadowFilter, 'pcss');
  assert.equal(WORLD_WATER_TUNING.reflMaxResolutionPx, 512);

  const worldPostSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'library/sdk/three/core/worldPost.ts'),
    'utf8',
  );
  for (const banned of [
    'EffectComposer',
    'RenderPass',
    'GTAOPass',
    'UnrealBloomPass',
    'ShaderPass',
    'OutputPass',
  ]) {
    assert.equal(worldPostSrc.includes(banned), false, `worldPost.ts purged ${banned}`);
  }
  const sdkThree = generateRuntimeSdk('three', [])[0]!.content;
  assert.doesNotMatch(sdkThree, /EffectComposer|GTAOPass|UnrealBloomPass|OutputPass/);
  assert.match(WORLD_GRADE_FRAGMENT_GLSL, /tPostEffects/);
  assert.match(WORLD_GRADE_FRAGMENT_GLSL, /\btexture\(tGradeLut, lutUv\)/);
  assert.doesNotMatch(WORLD_GRADE_FRAGMENT_GLSL, /#include\s*<tonemapping_fragment>/);
  assert.match(WORLD_GRADE_FRAGMENT_GLSL, /ashfoxLinearToSrgb/);
};

const assertDirectFboAndFrustumGate = (): void => {
  const scene = new THREE.Scene();
  const waterMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(10, 10).rotateX(-Math.PI / 2),
    new THREE.ShaderMaterial({
      uniforms: {
        uSceneColorMap: { value: null },
        uSceneDepthMap: { value: null },
        uHasSceneDepth: { value: 0 },
        uCameraNear: { value: 0.25 },
        uCameraFar: { value: 1000 },
        uResolution: { value: new THREE.Vector2() },
      },
    }),
  );
  scene.add(waterMesh);
  scene.userData.__ashfoxWaterPostRegistry = {
    meshes: new Set([waterMesh]),
    mats: new Set([waterMesh.material as THREE.ShaderMaterial]),
  };
  let blits = 0;
  const targets: (THREE.WebGLRenderTarget | null)[] = [];
  const triVertexCounts: number[] = [];
  let activeRt: THREE.WebGLRenderTarget | null = null;
  const fakeGl = {
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    NEAREST: 0x2600,
    SCISSOR_TEST: 0x0c11,
    getParameter: () => null,
    isEnabled: () => false,
    disable: () => undefined,
    enable: () => undefined,
    bindFramebuffer: () => undefined,
    blitFramebuffer: () => {
      blits += 1;
    },
  };
  const fakeFbos = new WeakMap<object, object>();
  const renderer = {
    toneMapping: THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1,
    autoClear: true,
    capabilities: { isWebGL2: true },
    properties: {
      get: (o: object) => {
        if (!fakeFbos.has(o)) fakeFbos.set(o, { __webglFramebuffer: {} });
        return fakeFbos.get(o);
      },
    },
    getContext: () => fakeGl,
    getPixelRatio: () => 1,
    getSize: (v: THREE.Vector2) => v.set(128, 128),
    getRenderTarget: () => activeRt,
    setRenderTarget: (rt: THREE.WebGLRenderTarget | null) => {
      activeRt = rt;
      targets.push(rt);
    },
    render: (s: THREE.Scene) => {
      assert.equal(renderer.toneMapping, THREE.NoToneMapping, 'the post stack owns tone mapping');
      if (s !== scene) {
        const mesh = s.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.Material>;
        triVertexCounts.push(mesh.geometry.getAttribute('position').count);
        assert.equal(activeRt === null, mesh.material.name === 'AshfoxWorldGradeShader');
        if (activeRt === null) assert.equal(mesh.material.toneMapped, false);
      }
    },
  } as unknown as THREE.WebGLRenderer;
  const post = createAshfoxWorldPost(renderer, scene);
  post.setEnabled(true);
  const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
  // Looking away from water: no refraction blits.
  cam.position.set(0, 5, 30);
  cam.lookAt(0, 5, 60);
  cam.updateMatrixWorld(true);
  assert.equal(post.render(cam), true);
  assert.equal(blits, 0, '0 water in frustum skips blitFramebuffer 100%');
  assert.deepEqual(triVertexCounts, Array(8).fill(3), '3-vertex fullscreen triangle rendered');
  // Looking at water: blit + water pass execute
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  assert.equal(post.render(cam), true);
  assert.equal(blits, 2, 'visible water triggers color+depth blit');
  assert.equal(renderer.toneMapping, THREE.ACESFilmicToneMapping, 'renderer setting restored');
  post.dispose();
  waterMesh.geometry.dispose();
  (waterMesh.material as THREE.Material).dispose();
};

const assertCsmTexelSnapAndDeclarativeShadow = (): void => {
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  const mkMesh = (name: string, extras: Record<string, unknown>) => {
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(2, 2, 2),
      new THREE.MeshStandardMaterial({ name }),
    );
    m.name = name;
    m.userData = extras;
    return m;
  };
  const shell = mkMesh('custom_wall', { ashfoxRole: 'structure_shell' });
  const scatterSolid = mkMesh('tree_trunk', { ashfoxRole: 'scatter_solid' });
  const leafShingle = mkMesh('canopy_shingle', { ashfoxRole: 'leaf_shingle' });
  const interior = mkMesh('prop_mug', { ashfoxRole: 'interior_props' });
  const explicitOff = mkMesh('explicit_off', {
    ashfoxCastShadow: false,
    ashfoxRole: 'structure_shell',
  });
  root.add(shell, scatterSolid, leafShingle, interior, explicitOff);
  scene.add(root);
  const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 500);
  const atmo = createAshfoxWorldAtmosphere(scene, undefined);
  atmo.attach(root, cam);
  atmo.setEnabled(true);
  assert.equal(shell.castShadow, true);
  assert.equal(scatterSolid.castShadow, true);
  assert.equal(leafShingle.castShadow, false);
  assert.equal(interior.castShadow, false);
  assert.equal(explicitOff.castShadow, false);

  const atmoGroup = scene.getObjectByName('ashfoxWorldAtmosphere')!;
  const dirLights = atmoGroup.children.filter(
    (c): c is THREE.DirectionalLight => (c as THREE.DirectionalLight).isDirectionalLight,
  );
  assert.equal(dirLights.length, 2, '2 CSM cascade directional lights');
  const [l0, l1] = dirLights as [THREE.DirectionalLight, THREE.DirectionalLight];
  assert.equal(l0.shadow.mapSize.width, 1024);
  assert.equal(l0.shadow.autoUpdate, true);
  assert.equal(l1.shadow.autoUpdate, false, 'Cascade 1 throttled via shadow.autoUpdate = false');

  // Frame 0: initial position triggers Cascade 1 update
  cam.position.set(0, 10, 0);
  cam.updateMatrixWorld(true);
  atmo.update(cam, 0.016);
  assert.equal(l1.shadow.needsUpdate, true);
  // Frame 1 (odd frame): updates; Frame 2 (even frame, tiny move <= 0.75m): skipped!
  atmo.update(cam, 0.016);
  assert.equal(l1.shadow.needsUpdate, true);
  cam.position.x += 0.1;
  cam.updateMatrixWorld(true);
  atmo.update(cam, 0.016);
  assert.equal(l1.shadow.needsUpdate, false, 'even frame with <=0.75m move skips Cascade 1');
  // Frame 3 (odd) vs Frame 4 (even with >0.75m move)
  atmo.update(cam, 0.016);
  cam.position.x += 1.2;
  cam.updateMatrixWorld(true);
  atmo.update(cam, 0.016);
  assert.equal(l1.shadow.needsUpdate, true, 'camera move >0.75m refreshes Cascade 1');
  atmo.dispose();
  [shell, scatterSolid, leafShingle, interior, explicitOff].forEach((m) => {
    m.geometry.dispose();
    (m.material as THREE.Material).dispose();
  });
};

const assertPlanarReflLodBias = (): void => {
  const scene = new THREE.Scene();
  const chunk = new THREE.Group();
  chunk.name = 'c_0_0';
  const lod0 = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial());
  lod0.name = 'c_0_0_LOD0';
  lod0.userData.ashfoxTier = 0;
  const lod1 = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
  lod1.name = 'c_0_0_LOD1';
  lod1.userData.ashfoxTier = 1;
  lod1.visible = false;
  chunk.add(lod0, lod1);
  const waterMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(32, 32).rotateX(-Math.PI / 2),
    new THREE.ShaderMaterial({
      uniforms: {
        uPlanarReflMap: { value: null },
        uHasPlanarRefl: { value: 0 },
        uReflMatrix: { value: new THREE.Matrix4() },
        uWaterY: { value: 0 },
      },
    }),
  );
  scene.add(chunk, waterMesh);
  const ctrl = createAshfoxPlanarWaterController();
  ctrl.refreshMeshes(new Set([waterMesh]), 0);
  const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
  cam.position.set(0, 6, 12);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  let lod0During = true;
  let lod1During = false;
  const renderer = {
    capabilities: { isWebGL2: true },
    xr: { enabled: false },
    shadowMap: { autoUpdate: true },
    getPixelRatio: () => 2,
    getSize: (v: THREE.Vector2) => v.set(1920, 1080),
    getRenderTarget: () => null,
    setRenderTarget: () => undefined,
    clear: () => undefined,
    render: () => {
      lod0During = lod0.visible;
      lod1During = lod1.visible;
    },
  } as unknown as THREE.WebGLRenderer;
  ctrl.renderReflection(
    renderer,
    scene,
    cam,
    new Set([waterMesh.material as THREE.ShaderMaterial]),
    new Set([waterMesh]),
  );
  assert.equal(lod0During, false, 'planar reflection hides LOD0');
  assert.equal(lod1During, true, 'planar reflection biases to LOD1/2');
  assert.equal(lod0.visible, true, 'LOD0 restored in finally');
  assert.equal(lod1.visible, false, 'LOD1 restored in finally');
  ctrl.dispose(scene);
  [lod0.geometry, lod1.geometry, waterMesh.geometry].forEach((g) => g.dispose());
  [lod0.material, lod1.material, waterMesh.material].forEach((m) =>
    (m as THREE.Material).dispose(),
  );
};

const assertRadiusStreamingAndInstancing = async (): Promise<void> => {
  const prevFetch = globalThis.fetch;
  const loadedUrls: string[] = [];
  const manifest = {
    ...WORLD_WIRE_FIXTURE,
    id: 'perf5x_world',
    size: 512,
    chunkSize: 64,
    chunksPerAxis: 8,
    horizonFile: 'world_horizon.glb',
    chunks: [
      { cx: 3, cz: 3 },
      { cx: 0, cz: 0 },
    ],
    settlements: [
      {
        placements: [
          { structure: 'cottage', alias: 'cot_a', position: [0, 0, 0], facingDeg: 0 },
          { structure: 'cottage', alias: 'cot_b', position: [12, 0, 8], facingDeg: 90 },
          { structure: 'cottage', alias: 'cot_c', position: [-10, 0, 10], facingDeg: 180 },
        ],
      },
    ],
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('perf5x.world.json')) {
      return new Response(JSON.stringify(manifest), { status: 200 });
    }
    return new Response(null, { status: 404 });
  };
  try {
    const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
    cam.position.set(-20, 10, -20);
    cam.updateMatrixWorld(true);
    const bundle = await loadWorldFromManifestUrl(
      'https://cdn.example/worlds/p/perf5x.world.json',
      {
        camera: cam,
        structures: { cottage: 'https://cdn.example/structures/cottage.glb' },
        loadGlb: async (url) => {
          loadedUrls.push(url);
          const g = new THREE.Group();
          if (url.includes('world_horizon.glb')) {
            // One quad in chunk 3_3 ([-64..0]) and one in chunk 0_0 ([-256..-192])
            const pos = new Float32Array([
              -60, 0, -60, -4, 0, -60, -4, 0, -4, -60, 0, -4, -250, 0, -250, -196, 0, -250, -196, 0,
              -196, -250, 0, -196,
            ]);
            const geo = new THREE.BufferGeometry();
            geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
            geo.setIndex([0, 2, 1, 0, 3, 2, 4, 6, 5, 4, 7, 6]);
            g.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial()));
            return { scene: g };
          }
          if (url.includes('cottage.glb')) {
            const shellLod0 = new THREE.Group();
            shellLod0.name = 'cottage_LOD0';
            shellLod0.userData.ashfoxTier = 0;
            shellLod0.add(
              Object.assign(
                new THREE.Mesh(
                  new THREE.BoxGeometry(4, 3, 4),
                  new THREE.MeshStandardMaterial({ name: 'cot_wall' }),
                ),
                { name: 'cottage_mesh' },
              ),
            );
            const shellLod1 = new THREE.Group();
            shellLod1.name = 'cottage_LOD1';
            shellLod1.userData.ashfoxTier = 1;
            shellLod1.add(
              Object.assign(
                new THREE.Mesh(
                  new THREE.BoxGeometry(4, 3, 4),
                  new THREE.MeshStandardMaterial({ name: 'cot_wall' }),
                ),
                { name: 'cottage_lod1_voxels' },
              ),
            );
            const interior = new THREE.Group();
            interior.name = 'cottage_interior_props';
            interior.userData = { ashfoxRole: 'interior_props', cullDistanceM: 64 };
            const intMesh = new THREE.Mesh(
              new THREE.BoxGeometry(1, 1, 1),
              new THREE.MeshStandardMaterial({ name: 'table', vertexColors: true }),
            );
            intMesh.name = 'cottage_interior_mesh';
            interior.add(intMesh);
            g.add(shellLod0, shellLod1, interior);
            return { scene: g };
          }
          // Chunk GLB with direct [LOD0, LOD1, LOD2] extras.ashfoxTier + water in streamed c_0_0
          if (url.includes('c_0_0.glb')) {
            g.userData.ashfoxLod = { sphere: [-224, 0, -224, 32] };
            const water = Object.assign(
              new THREE.Mesh(
                new THREE.PlaneGeometry(8, 8),
                new THREE.MeshBasicMaterial({ name: 'world_water' }),
              ),
              { name: 'c_0_0_water' },
            );
            g.add(water);
          }
          for (const t of [0, 1, 2]) {
            const tier = new THREE.Mesh(
              new THREE.BoxGeometry(4, 1, 4),
              new THREE.MeshBasicMaterial(),
            );
            tier.userData.ashfoxTier = t;
            g.add(tier);
          }
          return { scene: g };
        },
      },
    );
    const root = bundle.scene;
    const worldScene = new THREE.Scene();
    worldScene.add(root);
    const waterCtrl = mountWorldWater(root);
    assert.equal(
      loadedUrls.some((u) => u.includes('c_3_3.glb')),
      true,
      'in-radius chunk loaded',
    );
    assert.equal(
      loadedUrls.some((u) => u.includes('c_0_0.glb')),
      false,
      'beyond-152m chunk skipped',
    );
    const hzMesh = root.getObjectByName('world_horizon')!.children[0] as THREE.Mesh;
    assert.equal(hzMesh.geometry.drawRange.count, 6, 'horizon draws only beyond-radius tile 0_0');

    // Verify zero detached exterior shell InstancedMeshes + 64m interior_props culling
    const instMeshes: THREE.InstancedMesh[] = [];
    root.traverse((o) => {
      if ((o as THREE.InstancedMesh).isInstancedMesh) instMeshes.push(o as THREE.InstancedMesh);
    });
    assert.equal(instMeshes.length, 0, 'no detached exterior shell instanced meshes');
    const cotHost = root.getObjectByName('structure_cot_a')!;
    assert.equal(cotHost.getObjectByName('cottage_LOD0'), undefined, 'shell omitted');
    const lod = createLodController();
    lod.attachModel(root, new THREE.Box3().setFromObject(root));
    lod.update(new THREE.Vector3(0, 1, 0));
    const cotA = cotHost.getObjectByName('cottage_interior_props')!;
    assert.ok(cotA.getObjectByName('cottage_interior_mesh'), 'mounts full interior mesh');
    assert.equal(cotA.visible, true, 'interior_props visible at origin');
    lod.update(new THREE.Vector3(60, 1, 0));
    assert.equal(cotA.visible, true, 'interior_props stays visible <= 64m');
    lod.update(new THREE.Vector3(66, 1, 0));
    assert.equal(cotA.visible, false, 'interior_props culled > 64m');

    // Moving camera into c_0_0 streams c_0_0, binds its water, culls c_3_3 (> 152m), and keeps XZ sphere chunks visible
    lod.update(new THREE.Vector3(-224, 10, -224));
    await new Promise((r) => setTimeout(r, 15));
    lod.update(new THREE.Vector3(-224, 10, -224));
    assert.ok(
      loadedUrls.some((u) => u.includes('c_0_0.glb')),
      'streamed c_0_0 on approach',
    );
    assert.equal(root.getObjectByName('c_3_3')?.visible, false, 'c_3_3 hidden beyond 152m');
    const streamedWater = root.getObjectByName('c_0_0_water') as THREE.Mesh;
    assert.ok(
      (streamedWater.material as THREE.ShaderMaterial).isShaderMaterial,
      'streamed water bound',
    );
    const postReg = (
      worldScene.userData as { __ashfoxWaterPostRegistry?: { meshes: Set<THREE.Mesh> } }
    ).__ashfoxWaterPostRegistry;
    assert.ok(postReg?.meshes.has(streamedWater), 'streamed water registered in waterPost');
    lod.update(new THREE.Vector3(-224, 300, -224));
    assert.equal(root.getObjectByName('c_0_0')?.visible, true, 'XZ sphere cull ignores high Y');

    // Observation callers without opts.camera load all chunks unfiltered
    const obsUrls: string[] = [];
    await loadWorldFromManifestUrl('https://cdn.example/worlds/p/perf5x.world.json', {
      loadGlb: async (url) => (obsUrls.push(url), { scene: new THREE.Group() }),
    });
    assert.ok(
      obsUrls.some((u) => u.includes('c_3_3.glb')) && obsUrls.some((u) => u.includes('c_0_0.glb')),
      'no-camera load preserves all chunks for observation',
    );
    waterCtrl.dispose();

    // buildChunkLodGroup handles direct extras.ashfoxTier root children
    const directChunk = new THREE.Group();
    directChunk.name = 'c_1_1';
    for (const t of [0, 1, 2]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
      m.userData.ashfoxTier = t;
      directChunk.add(m);
    }
    const chunkLod = buildChunkLodGroup(directChunk);
    assert.ok(chunkLod && chunkLod.levels.length === 3, 'supports direct extras.ashfoxTier');
    lod.reset();
  } finally {
    globalThis.fetch = prevFetch;
  }
};

const run = async (): Promise<void> => {
  assertTuningAndZeroComposer();
  assertDirectFboAndFrustumGate();
  assertCsmTexelSnapAndDeclarativeShadow();
  assertPlanarReflLodBias();
  await assertRadiusStreamingAndInstancing();
};

const pending = run();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
else {
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
