import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateAllRuntimeSdks, type SdkManifestInput } from '../../src';
import {
  WORLD_POM_FRAG_PARS,
  WORLD_POM_FRAG_SETUP,
  WORLD_WATER_FRAGMENT_GLSL,
  WORLD_WATER_TUNING,
  WORLD_WATER_VERTEX_GLSL,
  applyObliqueClipToProjArray,
  computeReflectedCameraPose,
  computeUnderwaterBlend,
  patchThreePomShaderSource,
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
  assert.equal(mockShader.uniforms.uAshfoxPomFadeEnd?.value, 18);
  assert.equal(mockShader.uniforms.uAshfoxHeightMap?.value, heightTex);
  assert.match(mockShader.fragmentShader, /float denom = beforeH - afterH;/);
  assert.match(mockShader.fragmentShader, /-afterH \/ max\(denom, 0\.0001\)/);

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
  assert.match(csRuntime, /ConfigurePlanarReflection/);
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
  assert.match(gdRuntime, /func configure_planar_reflection\(/);
  assert.match(gdRuntime, /func update_planar_reflection\(/);
  assert.match(gdRuntime, /func update_underwater_optics\(/);
  assert.match(gdRuntime, /func bind_terrain_pom\(/);
  assert.match(gdRuntime, /func _bind_water_layers\(/);
  assert.match(gdRuntime, /\(cur as VisualInstance3D\)\.layers = _water_cull_mask/);
  assert.match(gdRuntime, /~_water_cull_mask/);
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
    const worldRoot = new THREE.Group();
    worldRoot.add(waterMesh);
    scene.add(worldRoot);

    const mounted = mountWorldWater(worldRoot);
    const mockSize = new THREE.Vector2(640, 400);
    let renderedTargets = 0;
    const fakeRenderer = {
      getSize: (v: THREE.Vector2) => v.copy(mockSize),
      getPixelRatio: () => 1,
      getRenderTarget: () => null,
      setRenderTarget: () => undefined,
      clear: () => undefined,
      render: () => {
        renderedTargets += 1;
      },
      xr: { enabled: false },
      shadowMap: { autoUpdate: true },
      capabilities: { isWebGL2: true },
    } as unknown as THREE.WebGLRenderer;

    // Above water: planar reflection renders and uHasPlanarRefl becomes 1
    cam.position.set(0, 6, 10);
    cam.lookAt(0, 2, 0);
    cam.updateMatrixWorld(true);
    mounted.renderReflection(fakeRenderer, scene, cam);
    const wMat = waterMesh.material as unknown as THREE.ShaderMaterial;
    assert.equal(renderedTargets, 1);
    assert.equal(wMat.uniforms.uHasPlanarRefl!.value, 1);
    assert.equal(wMat.uniforms.uIsUnderwater!.value, 0);
    assert.equal(scene.fog, surfaceFog);

    // Underwater: planar reflection skips cleanly, uIsUnderwater = 1, underwater fog applies
    cam.position.set(0, 0.5, 0);
    cam.lookAt(0, 2, -2);
    cam.updateMatrixWorld(true);
    mounted.renderReflection(fakeRenderer, scene, cam);
    assert.equal(renderedTargets, 1, 'underwater skips planar reflection pass');
    assert.equal(wMat.uniforms.uHasPlanarRefl!.value, 0);
    assert.equal(wMat.uniforms.uIsUnderwater!.value, 1);
    assert.notEqual(scene.fog, surfaceFog, 'underwater fog replaces surface fog');

    // Back above water: original surface fog is restored
    cam.position.set(0, 6, 10);
    cam.updateMatrixWorld(true);
    mounted.renderReflection(fakeRenderer, scene, cam);
    assert.equal(scene.fog, surfaceFog, 'surface fog restored when exiting water');

    mounted.dispose();
    waterGeo.dispose();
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
