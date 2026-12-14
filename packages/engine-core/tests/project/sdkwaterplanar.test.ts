import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateAllRuntimeSdks } from '../../src';
import {
  WORLD_WATER_FRAGMENT_GLSL,
  WORLD_WATER_TUNING,
  computeUnderwaterBlend,
  patchThreeTerrainArrayShaderSource,
} from '../../src/exports/worldSdk';
import {
  bindWorldRootPom,
  resolveAshfoxTerrainArray,
  mountAshfoxWorldWater as mountWorldWater,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { bindings, transpileClass } from '../support/nativewire/godot';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const ASSET_IDS = ['world.lake'];

// Run the emitted cache logic with numeric texture identities and stub renderer resources.
function waterSource(runtime: string) {
  const method = runtime.match(/^\tfunc _body_material\([^\n]+(?:\n\t\t[^\n]*)*/m)![0];
  const code = method
    .replace(': Material', ': Variant')
    .replace('-> Material', '-> Dictionary')
    .replaceAll(' is BaseMaterial3D', ' instanceof BaseMaterial3D')
    .replaceAll(' is ShaderMaterial', ' instanceof ShaderMaterial')
    .replace(' as ShaderMaterial', '')
    .replace(': Texture2D', ': Variant')
    .replace(/: ShaderMaterial(?=\n)/, ': Variant = null')
    .replace(': ShaderMaterial =', ': Variant =')
    .replaceAll('_set_water_uniforms(', 'var applied := _set_water_uniforms(');
  return transpileClass('Water', code.split('\n'));
}

function waterBinding(source: string, water: object[], custom: boolean) {
  let allocations = 0;
  class ShaderMaterial {
    static new() {
      allocations++;
      assert.ok(!custom, 'custom templates need only a duplicate');
      return new ShaderMaterial();
    }
    duplicate() {
      allocations++;
      return new ShaderMaterial();
    }
  }
  class BaseMaterial3D {
    constructor(readonly normal_texture: number | null) {}
  }
  const fields = {
    ...bindings,
    ShaderMaterial,
    BaseMaterial3D,
    manifest: { water },
    _water_material: custom ? new ShaderMaterial() : null,
    _water_by_body: {},
    _water_shader: null,
    Shader: { new: () => ({}) },
    WATER_SHADER: '',
    _tier: { waterCausticOctaves: 3 },
    ResolvedWater: { new: Object },
    _water_uniforms: () => ({}),
    _set_water_uniforms: Object.assign,
  };
  const bind = new Function(...Object.keys(fields), source + '\nreturn Water._body_material;')(
    ...Object.values(fields),
  ) as (
    index: number,
    base: BaseMaterial3D,
  ) => { ripple_map?: number; uHasRippleMap?: number; uWaterCausticOctaves: number };
  return {
    material: (texture: number | null, index = 0) => bind(index, new BaseMaterial3D(texture)),
    allocations: () => allocations,
  };
}

function verifyRippleCache(runtime: string) {
  const source = waterSource(runtime);
  const bodies = [{}, {}];
  for (const { water, custom } of [
    { water: bodies, custom: false },
    { water: bodies, custom: true },
    { water: [], custom: true },
  ]) {
    for (const order of [
      [null, 1, 2],
      [2, 1, null],
    ]) {
      const { material, allocations } = waterBinding(source, water, custom);
      const surfaces = order.map((texture) => material(texture));
      for (const [i, texture] of order.entries()) {
        const mat = surfaces[i]!;
        assert.equal(mat.ripple_map ?? null, texture);
        assert.equal(mat.uHasRippleMap ?? 0, texture === null ? 0 : 1);
        assert.equal(mat.uWaterCausticOctaves, 3);
        assert.equal(material(texture), mat);
      }
      assert.equal(material(1, -1), material(1));
      if (water.length) assert.notEqual(material(1, 1), material(1));
      assert.equal(allocations(), water.length ? 4 : 3);
    }
  }
}

const run = async (): Promise<void> => {
  const cam = new THREE.PerspectiveCamera(46, 1.5, 0.25, 1000);
  // 3. Pure math: smooth underwater transition across waterline
  assert.equal(computeUnderwaterBlend(0.5, 2.0, false), 0);
  assert.equal(computeUnderwaterBlend(2.5, 2.0, true), 0);
  const midUw = computeUnderwaterBlend(1.98, 2.0, true);
  assert.ok(midUw > 0 && midUw < 1, `expected smooth waterline blend, got ${midUw}`);
  assert.equal(computeUnderwaterBlend(1.5, 2.0, true), 1);

  // 4. 3-tier array POM GLSL + skipping world_horizon & LOD1/LOD2-only materials
  const testRoot = new THREE.Group();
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
  // #694 derives the terrain march stride from the quality tier.
  assert.match(arrPatched.fragmentShader, /float stride = 1\.0 \/ float\(ASHFOX_POM_STEPS\);/);
  assert.doesNotMatch(arrPatched.fragmentShader, /uniform ivec2 uAshfoxLayerOrientMask;/);
  assert.match(arrPatched.fragmentShader, /textureGrad\(uAshfoxTerrainOrmhArr/);
  assert.doesNotMatch(arrPatched.fragmentShader, /uAshfoxLayerOrient\[/);
  const arrAtlas = new THREE.DataTexture(new Uint8Array(4).fill(128), 1, 1);
  arrAtlas.needsUpdate = true;
  const arrMeta = {
    cols: 1,
    rows: 1,
    tilePx: 1,
    pomDepthM: [0.03],
    layerCount: 1,
  };
  const hzOnlyMat = new THREE.MeshStandardMaterial({
    name: 'world_terrain_hz_only',
    map: arrAtlas,
  });
  hzOnlyMat.userData.ashfoxTerrainArray = arrMeta;
  assert.deepEqual(resolveAshfoxTerrainArray(hzOnlyMat, testRoot)?.pomDepthM, [0.03]);
  for (const invalid of [undefined, 0.03, [], [0.03, 0.03], [NaN], [0], [-0.1]]) {
    hzOnlyMat.userData.ashfoxTerrainArray = { ...arrMeta, pomDepthM: invalid };
    assert.throws(() => resolveAshfoxTerrainArray(hzOnlyMat, testRoot), /relief depths/);
  }
  hzOnlyMat.userData.ashfoxTerrainArray = arrMeta;
  const lod1OnlyMat = new THREE.MeshStandardMaterial({ name: 'world_terrain_lod1', map: arrAtlas });
  const lod2OnlyMat = new THREE.MeshStandardMaterial({ name: 'world_terrain_lod2', map: arrAtlas });
  lod1OnlyMat.userData.ashfoxTerrainArray = arrMeta;
  lod2OnlyMat.userData.ashfoxTerrainArray = arrMeta;
  const hzNode = new THREE.Group();
  hzNode.name = 'world_horizon';
  hzNode.userData.ashfoxRole = 'horizon';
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
  const lod1Mesh = lod1Node.children[0] as THREE.Mesh;
  const lod2Mesh = lod2Node.children[0] as THREE.Mesh;
  assert.ok(lod1Mesh.material instanceof THREE.MeshPhysicalMaterial);
  assert.ok(lod2Mesh.material instanceof THREE.MeshPhysicalMaterial);
  assert.ok(
    (lod1Mesh.material.userData as { __ashfoxTerrainArr?: unknown }).__ashfoxTerrainArr instanceof
      THREE.DataArrayTexture,
    'LOD1 ashfoxTerrainArray material must bind Texture2DArray',
  );
  assert.ok(
    (lod2Mesh.material.userData as { __ashfoxTerrainArr?: unknown }).__ashfoxTerrainArr instanceof
      THREE.DataArrayTexture,
    'LOD2 ashfoxTerrainArray material must bind Texture2DArray',
  );

  // 5. Cross-engine parity across Three.js, Unity, and Godot
  const sdks = generateAllRuntimeSdks(ASSET_IDS);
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
  assert.match(csRuntime, /ConfigurePlanarReflection/);
  assert.match(csRuntime, /AshfoxReflDetailLayer = 1/);
  assert.match(csRuntime, /ReflMaxFarM = 220f/);
  assert.match(csRuntime, /ReflMaxResPx = 512/);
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
  const csTerrain = sdks.unity.find(
    (f) => f.fileName === 'AshfoxWorldTerrainArray.shader',
  )!.content;
  const refinement = 'float hit = hi - stride * below / max(above + below, 0.00001);';
  assert.equal(csTerrain.split(refinement).length - 1, 1, 'one URP terrain POM refinement');
  assert.ok(csRuntime.includes(`public const string TerrainArray = ${JSON.stringify(csTerrain)};`));
  assert.match(csWater, /_ReflectionTex/);
  assert.match(csWater, /_UnderwaterFactor/);
  verifyRippleCache(gdRuntime);
  assert.match(gdRuntime, /#define ASHFOX_POM_MID_TIER_MAX_M 120\.0/);
  assert.match(gdRuntime, /pom_mid_max\s*=\s*ASHFOX_POM_MID_TIER_MAX_M/);
  assert.match(gdRuntime, /func update_underwater_optics\(/);
  assert.match(gdRuntime, /func bind_terrain_atlases\(/);
  assert.match(gdRuntime, /float hit = hi - stride/);
  assert.match(gdWater, /underwater_factor/);
  assert.match(gdWater, /depth_draw_always/);
  assert.doesNotMatch(
    gdRuntime,
    /_water_cull_mask|_bind_water_layers_cached|_has_visible_water_in_frustum/,
  );
  assert.doesNotMatch(gdWater, /reflection_tex|refl_vp/);

  // 6. Runtime Three.js SDK & render-core underwater fog transitions
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-water-'));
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
    const wMat = waterMesh.material as unknown as THREE.ShaderMaterial;
    cam.position.set(0, 0.5, 0);
    cam.lookAt(0, 2, -2);
    cam.updateMatrixWorld(true);
    mounted.prepareCamera(scene, cam);
    assert.equal(wMat.uniforms.uIsUnderwater!.value, 1);
    assert.notEqual(scene.fog, surfaceFog, 'underwater fog replaces surface fog');

    // Back above water: original surface fog is restored
    cam.position.set(0, 6, 10);
    cam.lookAt(0, 2, 0);
    cam.updateMatrixWorld(true);
    mounted.prepareCamera(scene, cam);
    assert.equal(scene.fog, surfaceFog, 'surface fog restored when exiting water');

    for (const [name, src] of [
      ['three', WORLD_WATER_FRAGMENT_GLSL],
      ['unity', csWater],
      ['godot', gdWater],
    ] as const) {
      assert.ok(
        src.includes(String(WORLD_WATER_TUNING.contactFoamDepthM)),
        `${name} 0.38m contact foam`,
      );
      assert.ok(
        src.includes(String(WORLD_WATER_TUNING.bloomSafeMaxLum)),
        `${name} bloom luminance cap`,
      );
    }
    assert.match(
      WORLD_WATER_FRAGMENT_GLSL,
      /linearizeSceneDepth\(refrDepth\) >= vViewZ - 0\.015/,
      'Three SSR depth gate',
    );
    assert.match(WORLD_WATER_FRAGMENT_GLSL, /uSceneColorMap/, 'Three opaque scene color map');
    assert.match(WORLD_WATER_FRAGMENT_GLSL, /uSceneDepthMap/, 'Three hardware scene depth map');

    mounted.dispose();
    waterGeo.dispose();
    floraMesh.geometry.dispose();
    microProp.geometry.dispose();
    macroProp.geometry.dispose();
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
