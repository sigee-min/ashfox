import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateAllRuntimeSdks, type SdkManifestInput } from '../../src';
import {
  ASHFOX_POM_ENABLE_UNIFORM,
  ASHFOX_REFL_DETAIL_LAYER,
  WORLD_POM_FRAG_PARS,
  WORLD_POM_FRAG_SETUP,
  WORLD_WATER_FRAGMENT_GLSL,
  WORLD_WATER_TUNING,
  WORLD_WATER_VERTEX_GLSL,
  applyObliqueClipToProjArray,
  computeReflectedCameraPose,
  computeUnderwaterBlend,
  patchThreePomShaderSource,
  patchThreeTerrainArrayShaderSource,
} from '../../src/exports/worldSdk';
import { bindWorldRootPom } from '../../../render-core/src/worldWaterPom';
import { mountWorldWater } from '../../../render-core/src/worldWater';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const MANIFEST: SdkManifestInput = {
  name: 'planar_water_test',
  assets: [{ id: 'world.lake', kind: 'world', path: 'worlds/lake.world.json' }],
};

const run = async (): Promise<void> => {
  // 1. Pure math: mirrored camera pose across y = waterY
  const pose = computeReflectedCameraPose([10, 6, -4], [0, -0.25, -0.75], [0, 1, 0], 2.0);
  assert.deepEqual(pose.position, [10, -2, -4]);
  assert.deepEqual(pose.target, [10, -1.75, -4.75]);
  assert.deepEqual(pose.up, [0, -1, 0]);

  // 2. Pure math: oblique near clip matrix modification & degenerate guard
  const cam = new THREE.PerspectiveCamera(46, 1.5, 0.25, 1000);
  cam.updateProjectionMatrix();
  const projArr = [...cam.projectionMatrix.elements];
  assert.equal(applyObliqueClipToProjArray(projArr, [0.2, 0.8, -0.6, -5.0]), true);
  assert.notEqual(projArr[2], cam.projectionMatrix.elements[2]);
  assert.notEqual(projArr[6], cam.projectionMatrix.elements[6]);
  assert.notEqual(projArr[10], cam.projectionMatrix.elements[10]);
  assert.equal(applyObliqueClipToProjArray(new Array(16).fill(0), [0, 1, 0, -1]), false);

  // 3. Pure math: smooth underwater transition across waterline
  assert.equal(computeUnderwaterBlend(0.5, 2.0, false), 0);
  assert.equal(computeUnderwaterBlend(2.5, 2.0, true), 0);
  const midUw = computeUnderwaterBlend(1.98, 2.0, true);
  assert.ok(midUw > 0 && midUw < 1, `expected smooth waterline blend, got ${midUw}`);
  assert.equal(computeUnderwaterBlend(1.5, 2.0, true), 1);

  // 4. Distance-faded POM (0-18m) patches only materials carrying a height map
  assert.match(WORLD_POM_FRAG_PARS, /ashfoxComputePomUv/);
  assert.match(WORLD_POM_FRAG_SETUP, /ashfoxPomUv/);
  const patched = patchThreePomShaderSource(THREE.ShaderLib.standard.fragmentShader);
  assert.match(patched, /texture2D\(\s*map,\s*ashfoxPomUv\s*\)/);
  assert.match(patched, /texture2D\(\s*normalMap,\s*ashfoxPomUv\s*\)/);

  const plainMat = new THREE.MeshStandardMaterial({ name: 'plain_gltf' });
  const heightTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
  const pomMat = new THREE.MeshStandardMaterial({ name: 'world_voxel_terrain_pbr' });
  const testRoot = new THREE.Group();
  testRoot.userData.terrainHeightMap = heightTex;
  const plainMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), plainMat);
  const pomMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), pomMat);
  testRoot.add(plainMesh, pomMesh);
  bindWorldRootPom(testRoot, testRoot);
  assert.equal(
    (plainMat.userData as { __ashfoxPomTex?: unknown }).__ashfoxPomTex,
    undefined,
    'glTF materials without heightPng must remain untouched',
  );
  assert.equal((pomMat.userData as { __ashfoxPomTex?: unknown }).__ashfoxPomTex, heightTex);
  const mockShader = {
    uniforms: {} as Record<string, { value: unknown }>,
    fragmentShader: THREE.ShaderLib.standard.fragmentShader,
  };
  pomMat.onBeforeCompile(
    mockShader as unknown as THREE.WebGLProgramParametersWithUniforms,
    {} as THREE.WebGLRenderer,
  );
  assert.equal(mockShader.uniforms.uAshfoxPomFadeEnd?.value, 10);
  assert.equal(mockShader.uniforms.uAshfoxPomFadeStart?.value, 5);
  assert.equal(mockShader.uniforms.uAshfoxHeightMap?.value, heightTex);
  assert.equal(mockShader.uniforms.uAshfoxPomEnable?.value, 1);
  assert.match(mockShader.fragmentShader, /float denom = beforeH - afterH;/);
  assert.match(mockShader.fragmentShader, /-afterH \/ max\(denom, 0\.0001\)/);

  // 4b. 3-tier POM GLSL + skipping world_horizon & LOD1/LOD2-only materials
  assert.equal(WORLD_WATER_TUNING.pomFadeStartM, 5);
  assert.equal(WORLD_WATER_TUNING.pomFadeEndM, 10);
  assert.equal(WORLD_WATER_TUNING.pomMidTierMaxM, 120);
  const arrPatched = patchThreeTerrainArrayShaderSource(
    THREE.ShaderLib.standard.vertexShader,
    THREE.ShaderLib.standard.fragmentShader,
  );
  assert.match(arrPatched.fragmentShader, /#define ASHFOX_POM_MID_TIER_MAX_M 120\.0/);
  assert.match(
    arrPatched.fragmentShader,
    /bool ashfoxFarTier = ashfoxDist > ASHFOX_POM_MID_TIER_MAX_M;/,
  );
  assert.match(arrPatched.fragmentShader, /if \(!ashfoxFarTier && uAshfoxHasNormArr > 0\.5\)/);
  assert.match(arrPatched.fragmentShader, /float numLayers = mix\(2\.0, 3\.0,/);
  assert.doesNotMatch(arrPatched.fragmentShader, /uniform ivec2 uAshfoxLayerOrientMask;/);
  assert.match(arrPatched.fragmentShader, /textureLod\(uAshfoxTerrainOrmhArr/);
  assert.doesNotMatch(arrPatched.fragmentShader, /uAshfoxLayerOrient\[/);
  const hzOnlyMat = new THREE.MeshStandardMaterial({ name: 'world_terrain_hz_only' });
  const arrAtlas = new THREE.DataTexture(new Uint8Array(4).fill(128), 1, 1);
  arrAtlas.needsUpdate = true;
  const arrMeta = {
    cols: 1,
    rows: 1,
    tilePx: 1,
    layerCount: 1,
    orientableLayers: [],
    lipLayers: [],
  };
  const lod1OnlyMat = new THREE.MeshStandardMaterial({ name: 'world_terrain_lod1', map: arrAtlas });
  const lod2OnlyMat = new THREE.MeshStandardMaterial({ name: 'world_terrain_lod2', map: arrAtlas });
  lod1OnlyMat.userData.ashfoxTerrainArray = arrMeta;
  lod2OnlyMat.userData.ashfoxTerrainArray = arrMeta;
  const hzNode = new THREE.Group();
  hzNode.name = 'world_horizon';
  hzNode.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), hzOnlyMat));
  const lod1Node = new THREE.Group();
  lod1Node.name = 'c_0_0_LOD1';
  lod1Node.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), lod1OnlyMat));
  const lod2Node = new THREE.Group();
  lod2Node.name = 'c_0_0_LOD2';
  lod2Node.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), lod2OnlyMat));
  testRoot.add(hzNode, lod1Node, lod2Node);
  bindWorldRootPom(testRoot, testRoot);
  assert.equal(
    (hzOnlyMat.userData as { __ashfoxPomTex?: unknown }).__ashfoxPomTex,
    undefined,
    'world_horizon-only material must never bind POM',
  );
  assert.ok(
    (lod1OnlyMat.userData as { __ashfoxTerrainArr?: unknown }).__ashfoxTerrainArr instanceof
      THREE.DataArrayTexture,
    'LOD1 ashfoxTerrainArray material must bind Texture2DArray',
  );
  assert.ok(
    (lod2OnlyMat.userData as { __ashfoxTerrainArr?: unknown }).__ashfoxTerrainArr instanceof
      THREE.DataArrayTexture,
    'LOD2 ashfoxTerrainArray material must bind Texture2DArray',
  );

  // 5. Cross-engine parity across Three.js, Unity, and Godot
  const sdks = generateAllRuntimeSdks(MANIFEST);
  const threeTs = sdks.three[0]!.content;
  const csRuntime = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const csWater = sdks.unity.find((f) => f.fileName === 'AshfoxWorldWater.shader')!.content;
  const gdRuntime = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  const gdWater = sdks.godot.find((f) => f.fileName === 'ashfox_world_water.gdshader')!.content;

  for (const [name, src] of [
    ['three', WORLD_WATER_FRAGMENT_GLSL],
    ['unity', csWater],
    ['godot', gdWater],
  ] as const) {
    assert.ok(src.includes(String(WORLD_WATER_TUNING.snellCritCos)), `${name} Snell critical cos`);
    assert.ok(
      src.includes(String(WORLD_WATER_TUNING.toksvigDistMeters)),
      `${name} Toksvig distance filter`,
    );
    assert.match(src, /refract\(/, `${name} underwater Snell refraction`);
  }
  assert.match(WORLD_WATER_VERTEX_GLSL, /uReflMatrix/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /uPlanarReflMap/);
  assert.match(threeTs, /ASHFOX_REFL_DETAIL_LAYER = 1/);
  assert.match(threeTs, /"reflMaxFarM":\s*220/);
  assert.match(threeTs, /"reflMaxResolutionPx":\s*1024/);
  assert.match(threeTs, /ASHFOX_POM_ENABLE_UNIFORM/);
  assert.match(threeTs, /Math\.min\(pCam\.far,\s*tuning\.reflMaxFarM\)/);
  assert.match(threeTs, /waterTuning\.reflMaxResolutionPx\s*\/\s*Math\.max/);
  assert.match(csRuntime, /ConfigurePlanarReflection/);
  assert.match(csRuntime, /AshfoxReflDetailLayer = 1/);
  assert.match(csRuntime, /ReflMaxFarM = 220f/);
  assert.match(csRuntime, /ReflMaxResPx = 1024/);
  assert.match(csRuntime, /HasVisibleWaterInFrustum/);
  assert.match(csRuntime, /Mathf\.Min\(mainCam\.farClipPlane,\s*AshfoxReflMaxFarM\)/);
  assert.match(csRuntime, /Shader\.SetGlobalFloat\("_AshfoxPomEnable"/);
  assert.match(csRuntime, /120\.0/);
  assert.match(csRuntime, /RenderPlanarReflection/);
  assert.match(csRuntime, /UpdateUnderwaterOptics/);
  assert.match(csRuntime, /BindTerrainPom/);
  assert.match(
    csRuntime,
    /_savedFogEnabled = RenderSettings\.fog; _savedFogMode = RenderSettings\.fogMode;/,
  );
  assert.match(
    csRuntime,
    /RenderSettings\.fog = _savedFogEnabled; RenderSettings\.fogMode = _savedFogMode;/,
  );
  assert.match(csRuntime, /float denom = beforeH - afterH;/);
  assert.match(csWater, /_ReflectionTex/);
  assert.match(csWater, /_UnderwaterFactor/);
  assert.match(gdRuntime, /const ASHFOX_REFL_DETAIL_MASK: int = 1 << 1/);
  assert.match(gdRuntime, /func _has_visible_water_in_frustum\(/);
  assert.match(gdRuntime, /#define ASHFOX_POM_MID_TIER_MAX_M 120\.0/);
  assert.match(gdRuntime, /pom_mid_max\s*=\s*ASHFOX_POM_MID_TIER_MAX_M/);
  assert.match(gdRuntime, /func configure_planar_reflection\(/);
  assert.match(gdRuntime, /func update_planar_reflection\(/);
  assert.match(gdRuntime, /func update_underwater_optics\(/);
  assert.match(gdRuntime, /func bind_terrain_pom\(/);
  assert.match(gdRuntime, /func _bind_water_layers_cached\(/);
  assert.match(gdRuntime, /\(mi as VisualInstance3D\)\.layers = _water_cull_mask/);
  assert.match(gdRuntime, /~_water_cull_mask & ~ASHFOX_REFL_DETAIL_MASK/);
  assert.match(gdRuntime, /float denom = before_h - after_h;/);
  assert.match(gdWater, /reflection_tex/);
  assert.match(gdWater, /underwater_factor/);

  // 6. Runtime Three.js SDK & render-core planar reflection + underwater fog transitions
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-planar-'));
  try {
    const transpiled = ts.transpileModule(threeTs, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    });
    const mod = { exports: {} as Record<string, unknown> };
    const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
    new Function('exports', 'require', 'module', transpiled.outputText)(
      mod.exports,
      repoRequire,
      mod,
    );
    const scene = new THREE.Scene();
    const surfaceFog = new THREE.FogExp2('#cfe4f7', 0.0012);
    scene.fog = surfaceFog;
    const waterGeo = new THREE.PlaneGeometry(40, 40);
    waterGeo.rotateX(-Math.PI / 2);
    const waterMesh = new THREE.Mesh(
      waterGeo,
      new THREE.MeshStandardMaterial({ name: 'world_water' }),
    );
    waterMesh.name = 'horizon_water';
    waterMesh.position.y = 2.0;
    const floraMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.MeshStandardMaterial({ name: 'world_flora_mask' }),
    );
    floraMesh.name = 'c_0_0_flora';
    const microProp = new THREE.Mesh(
      new THREE.BoxGeometry(0.4, 0.8, 0.4),
      new THREE.MeshStandardMaterial({ name: 'world_scatter' }),
    );
    microProp.name = 'village_lantern';
    const macroProp = new THREE.Mesh(
      new THREE.BoxGeometry(4, 4, 4),
      new THREE.MeshStandardMaterial({ name: 'world_scatter' }),
    );
    macroProp.name = 'village_well';
    const worldRoot = new THREE.Group();
    worldRoot.add(waterMesh, floraMesh, microProp, macroProp);
    scene.add(worldRoot);

    const mounted = mountWorldWater(worldRoot);
    assert.equal(floraMesh.layers.mask, 1 << ASHFOX_REFL_DETAIL_LAYER);
    assert.equal(microProp.layers.mask, 1 << ASHFOX_REFL_DETAIL_LAYER);
    assert.equal(macroProp.layers.mask, 1, 'macro props remain visible in planar reflections');

    const mockSize = new THREE.Vector2(3840, 2160);
    let renderedTargets = 0;
    let clears = 0;
    let setTargets = 0;
    let lastRt: THREE.WebGLRenderTarget | null = null;
    let lastReflCamFar = 0;
    let lastReflCamMask = -1;
    let pomDuringRender = -1;
    const fakeRenderer = {
      getSize: (v: THREE.Vector2) => v.copy(mockSize),
      getPixelRatio: () => 2,
      getRenderTarget: () => null,
      setRenderTarget: (rt: THREE.WebGLRenderTarget | null) => {
        setTargets += 1;
        if (rt) lastRt = rt;
      },
      clear: () => {
        clears += 1;
      },
      render: (_s: THREE.Scene, rCam: THREE.PerspectiveCamera) => {
        renderedTargets += 1;
        lastReflCamFar = rCam.far;
        lastReflCamMask = rCam.layers.mask;
        pomDuringRender = ASHFOX_POM_ENABLE_UNIFORM.value;
      },
      xr: { enabled: false },
      shadowMap: { autoUpdate: true },
      capabilities: { isWebGL2: true },
    } as unknown as THREE.WebGLRenderer;

    // Above water in view: planar reflection renders with RT <= 1024px, far <= 220, Layer 1 masked, POM off
    cam.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
    cam.position.set(0, 6, 10);
    cam.lookAt(0, 2, 0);
    cam.updateMatrixWorld(true);
    mounted.renderReflection(fakeRenderer, scene, cam);
    const wMat = waterMesh.material as unknown as THREE.ShaderMaterial;
    assert.equal(renderedTargets, 1);
    assert.equal(wMat.uniforms.uHasPlanarRefl!.value, 1);
    assert.equal(wMat.uniforms.uIsUnderwater!.value, 0);
    assert.equal(scene.fog, surfaceFog);
    assert.equal(lastReflCamFar, 220);
    assert.equal(lastReflCamMask, cam.layers.mask & ~(1 << ASHFOX_REFL_DETAIL_LAYER));
    assert.equal(lastRt!.width, 1024);
    assert.equal(lastRt!.height, 576);
    assert.equal(pomDuringRender, 0, 'reflection pass must execute 0 POM steps');
    assert.equal(ASHFOX_POM_ENABLE_UNIFORM.value, 1, 'POM restored after reflection pass');

    // Off-frustum camera looking away from water: 0 draw calls, 0 clears, 0 RT switches
    const prevRenders = renderedTargets;
    const prevClears = clears;
    const prevSetTargets = setTargets;
    cam.position.set(0, 6, 30);
    cam.lookAt(0, 6, 60);
    cam.updateMatrixWorld(true);
    mounted.renderReflection(fakeRenderer, scene, cam);
    assert.equal(renderedTargets, prevRenders, 'off-frustum water triggers 0 reflection draws');
    assert.equal(clears, prevClears, 'off-frustum water triggers 0 RT clears');
    assert.equal(setTargets, prevSetTargets, 'off-frustum water triggers 0 RT state changes');
    assert.equal(wMat.uniforms.uHasPlanarRefl!.value, 0);

    // Off-screen elevated pool behind camera must NOT hijack waterY
    const highBehindGeo = new THREE.PlaneGeometry(40, 40);
    highBehindGeo.rotateX(-Math.PI / 2);
    const highBehindMesh = new THREE.Mesh(
      highBehindGeo,
      new THREE.MeshStandardMaterial({ name: 'world_water' }),
    );
    highBehindMesh.name = 'high_pool_water';
    highBehindMesh.position.set(0, 12, 80);
    const frontWaterMesh = new THREE.Mesh(
      waterGeo,
      new THREE.MeshStandardMaterial({ name: 'world_water' }),
    );
    frontWaterMesh.name = 'front_water';
    frontWaterMesh.position.y = 2.0;
    const highRoot = new THREE.Group();
    highRoot.add(frontWaterMesh, highBehindMesh);
    scene.add(highRoot);
    const highMounted = mountWorldWater(highRoot);
    cam.position.set(0, 14, 15);
    cam.lookAt(0, 2, -5);
    cam.updateMatrixWorld(true);
    highMounted.renderReflection(fakeRenderer, scene, cam);
    const highMat = frontWaterMesh.material as unknown as THREE.ShaderMaterial;
    assert.ok(
      Math.abs(Number(highMat.uniforms.uWaterY!.value) - 2) < 1e-4,
      'off-screen elevated pool must not hijack waterY',
    );
    highMounted.dispose();
    scene.remove(highRoot);

    // Underwater: planar reflection skips cleanly, uIsUnderwater = 1, underwater fog applies
    const rendersBeforeUw = renderedTargets;
    cam.position.set(0, 0.5, 0);
    cam.lookAt(0, 2, -2);
    cam.updateMatrixWorld(true);
    mounted.renderReflection(fakeRenderer, scene, cam);
    assert.equal(renderedTargets, rendersBeforeUw, 'underwater skips planar reflection pass');
    assert.equal(wMat.uniforms.uHasPlanarRefl!.value, 0);
    assert.equal(wMat.uniforms.uIsUnderwater!.value, 1);
    assert.notEqual(scene.fog, surfaceFog, 'underwater fog replaces surface fog');

    // Back above water: original surface fog is restored
    cam.position.set(0, 6, 10);
    cam.lookAt(0, 2, 0);
    cam.updateMatrixWorld(true);
    mounted.renderReflection(fakeRenderer, scene, cam);
    assert.equal(scene.fog, surfaceFog, 'surface fog restored when exiting water');

    // Pillar 2: Planar reflection caching skips static-camera renders (<2 frames)
    const rendersBeforeStatic = renderedTargets;
    mounted.renderReflection(fakeRenderer, scene, cam);
    mounted.renderReflection(fakeRenderer, scene, cam);
    assert.equal(renderedTargets, rendersBeforeStatic, 'static camera skips <2 frames');
    mounted.renderReflection(fakeRenderer, scene, cam);
    assert.equal(renderedTargets, rendersBeforeStatic + 1, 'refreshes after 2 skipped frames');
    cam.position.x += 0.05;
    cam.updateMatrixWorld(true);
    mounted.renderReflection(fakeRenderer, scene, cam);
    assert.equal(renderedTargets, rendersBeforeStatic + 2, 'camera move >=0.02m refreshes');

    // AAA shader parity checks: elevation-gated planarValid, SSR depth gate, contact foam, bloom cap
    for (const [name, src] of [
      ['three', WORLD_WATER_FRAGMENT_GLSL],
      ['unity', csWater],
      ['godot', gdWater],
    ] as const) {
      assert.ok(src.includes('0.15') && src.includes('0.55'), `${name} planarValid bounds`);
      assert.ok(
        src.includes(String(WORLD_WATER_TUNING.contactFoamDepthM)),
        `${name} 0.38m contact foam`,
      );
      assert.ok(
        src.includes(String(WORLD_WATER_TUNING.bloomSafeMaxLum)),
        `${name} bloom luminance cap`,
      );
    }
    assert.match(WORLD_WATER_FRAGMENT_GLSL, /refrSceneZ >= vViewZ/, 'Three SSR depth gate');
    assert.match(WORLD_WATER_FRAGMENT_GLSL, /uSceneColorMap/, 'Three opaque scene color map');
    assert.match(WORLD_WATER_FRAGMENT_GLSL, /uSceneDepthMap/, 'Three hardware scene depth map');
    const smoothstep = (e0: number, e1: number, x: number) => {
      const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
      return t * t * (3 - 2 * t);
    };
    const evalPlanarValid = (dy: number, fallMask: number) =>
      (1 - smoothstep(WORLD_WATER_TUNING.planarValidMinM, WORLD_WATER_TUNING.planarValidMaxM, dy)) *
      (1 - fallMask);
    assert.equal(evalPlanarValid(0.65, 0), 0, 'planarValid == 0 when |y - uWaterY| > 0.6m');
    assert.equal(evalPlanarValid(0.0, 1), 0, 'planarValid == 0 on vertical waterfall faces');

    mounted.dispose();
    waterGeo.dispose();
    highBehindGeo.dispose();
    floraMesh.geometry.dispose();
    microProp.geometry.dispose();
    macroProp.geometry.dispose();
    plainMesh.geometry.dispose();
    pomMesh.geometry.dispose();
    plainMat.dispose();
    pomMat.dispose();
    heightTex.dispose();
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
