import './ambientpacking';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import * as post from '../../../../packages/library/sdk/spec/post';
import { validateTextures } from '../../src/validation/document/textures';
import { floraCoverage } from '../../../../packages/library/sdk/three/adapters/v185';
import { patchThreeTerrainArrayShaderSource } from '../../src/exports/worldSdk';
import {
  emitGlslCore,
  gf,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
} from '../support/chromeHarness';
import { checkLayerDecoder } from '../support/layerdecoder';
import { registerTest } from '../support/pending';
import { readRepo } from './harness';

// 1. Cross-engine terrain POM shader contract & texture validation.
const csTerrainArr = generateRuntimeSdk('unity', ['m']).find(
  (f) => f.fileName === 'AshfoxWorldTerrainArray.shader',
)!.content;
const gdTerrainArr =
  readRepo('packages/library/sdk/godot/adapters/v4/shaders/ashfox_terrain_arr.gdshader') +
  '\n' +
  readRepo('packages/library/sdk/godot/adapters/v4/shaders/direct_light.glsl');
const gdScatter =
  readRepo('packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_scatter.gdshader') +
  '\n' +
  readRepo('packages/library/sdk/godot/adapters/v4/shaders/direct_light.glsl');
assert.ok(!gdScatter.includes('#define ASHFOX_HAS_DIRECT_CREVICE'));
assert.ok(gdTerrainArr.includes('#define ASHFOX_HAS_DIRECT_CREVICE'));
const { fragmentShader: threePom } = patchThreeTerrainArrayShaderSource(
  THREE.ShaderLib.standard.vertexShader,
  THREE.ShaderLib.standard.fragmentShader,
);
[csTerrainArr, gdTerrainArr, threePom].forEach(checkLayerDecoder);

const pomFunctions = [
  ...readRepo('packages/library/sdk/shader-core/terrainPom.core.glsl').matchAll(
    /(?:float|vec2) (ashfoxPom\w+)\(/g,
  ),
];
assert.ok(pomFunctions.length >= 7);
for (const shader of [csTerrainArr, gdTerrainArr]) {
  const outside = shader.split('@ashfox:generated-end terrainPom')[1]!;
  for (const [, name] of pomFunctions) {
    if (name !== 'ashfoxPomTransmissionFloor') assert.ok(outside.includes(name!), name);
  }
}
for (const pomDepthM of [0.05, 0.0501]) {
  const errors: string[] = [];
  validateTextures(
    {
      tile: {
        id: 'tile',
        name: 'tile',
        width: 16,
        height: 16,
        visible: true,
        sampling: 'nearest',
        colorSpace: 'srgb',
        renderMode: 'default',
        renderSides: 'front',
        source: {
          bucket: 'textures',
          key: 'tile',
          contentType: 'image/png',
          contentHash: 'hash',
        },
        pbr: { roughness: 1, metallic: 0, pomDepthM },
      },
    },
    { valid: true, add: (f) => errors.push(f.path!) },
  );
  assert.deepEqual(errors, pomDepthM > 0.05 ? ['textures.tile.pbr.pomDepthM'] : []);
}
assert.equal(floraCoverage(LOOK_QUALITY_TIERS.mobile, 4), false);
assert.equal(floraCoverage(LOOK_QUALITY_TIERS.high, 2), true);
{
  const tiers = ['mobile', 'balanced', 'high', 'ultra'] as const;
  assert.equal(LOOK_QUALITY_TIERS.mobile.pomSteps, 0);
  assert.equal(LOOK_QUALITY_TIERS.mobile.pomShadowSteps, 0);
  assert.ok(LOOK_QUALITY_TIERS.balanced.pomSteps > 4);
  assert.ok(LOOK_QUALITY_TIERS.balanced.pomShadowSteps > 0);
  for (let i = 1; i < tiers.length; i += 1) {
    assert.ok(LOOK_QUALITY_TIERS[tiers[i]!].pomSteps > LOOK_QUALITY_TIERS[tiers[i - 1]!].pomSteps);
    assert.ok(
      LOOK_QUALITY_TIERS[tiers[i]!].pomShadowSteps >
        LOOK_QUALITY_TIERS[tiers[i - 1]!].pomShadowSteps,
    );
  }
}

// 1b. Look C post contract, tier budgets, invalid-input diagnostics & cross-engine parity.
{
  const ok = { version: 1, width: 1920, height: 1080, nearM: 0.25, farM: 400 };
  const bad = { ...ok, version: 9, width: 0, nearM: 5, farM: 2, linearColor: false };
  const bad2 = {
    ...bad,
    normalSpace: 'world' as const,
    exposureEv: NaN,
    formats: { sceneColor: 'RGBA8' as const },
  };
  const res = post.validatePostFrameInput(bad2);
  const codes = 'version extent depth exposure color_space normal_space format'.split(' ');
  assert.equal(post.POST_CONTRACT_VERSION, 1);
  assert.equal(post.validatePostFrameInput(ok).ok, true);
  assert.deepEqual(
    [res.ok, res.diagnostics.map((d) => d.code)],
    [false, codes.map((c) => `post.${c}`)],
  );
  assert.deepEqual(Object.values(post.normalizePostMaterialInput()), [1, 0, 0, 1]);
  const cut = { historyValid: true, resized: false, tierChanged: false, cameraCut: true };
  assert.equal(post.shouldResetPostHistory(cut), true);
  assert.equal(post.shouldResetPostHistory({ ...cut, cameraCut: false, worldChanged: true }), true);
  assert.equal(
    post.shouldResetPostHistory({ ...cut, cameraCut: false, invalidHistory: true }),
    true,
  );
  for (const t of ['balanced', 'high', 'ultra'] as const) {
    assert.ok(
      post.estimatePostTransientBytes(1920, 1080, t) <=
        post.POST_QUALITY_TIERS[t].transientBudgetMb * 2 ** 20,
    );
    assert.ok(
      post.estimateTemporalCameraBytes(1920, 1080, t, post.POST_QUALITY_TIERS[t].ssrScale) <=
        post.TEMPORAL_CAMERA_TIERS[t].extraBudgetMb * 2 ** 20,
    );
  }
  assert.deepEqual(
    ['mobile', 'balanced', 'high', 'ultra'].map(
      (t) => post.TEMPORAL_CAMERA_TIERS[t as LookQualityTier].jitterFrames,
    ),
    [0, 8, 16, 32],
  );
  let ev60 = 2;
  for (let i = 0; i < 60; i += 1) ev60 = post.adaptExposureEv(ev60, -2, 1 / 60);
  const ev1 = post.adaptExposureEv(2, -2, 1);
  assert.ok(Math.abs(ev60 - ev1) < 1e-6, 'frame-rate independent adaptation');
  const brightStep = Math.abs(post.adaptExposureEv(2, -2, 0.5) - 2);
  const darkStep = Math.abs(post.adaptExposureEv(-2, 2, 0.5) - -2);
  assert.ok(brightStep > darkStep, 'asymmetric: bright adapts faster than dark');
  assert.ok(
    post.validateAutoExposureConfig({ ...post.DEFAULT_AUTO_EXPOSURE, maxEv: -8 }).length > 0,
  );
  assert.ok(post.jitterOffsetPx(3, 16).every((v) => v >= -0.5 && v <= 0.5));
  const gd = generateRuntimeSdk('godot', ['m']).find((x) => x.fileName === 'ashfox_post.gdshader')!;
  const cs = generateRuntimeSdk('unity', ['m']).find(
    (x) => x.fileName === 'AshfoxPostProcess.shader',
  )!;
  const three = readRepo('packages/library/sdk/three/adapters/v185/shaders/post.glsl');
  const syms =
    'AgxLinear BloomThreshold SsrWeight SsrHitValid ClipAabb BilateralWeight GtaoSliceOccl LinearToSrgb LogLum TargetEv AdaptEv MotionUv ReliefMotionUv RgbToYCoCg TaaAlpha TaaResolve'.split(
      ' ',
    );
  for (const s of [three, gd.content, cs.content]) {
    assert.ok(syms.every((k) => s.includes(`ashfoxPost${k}`)) && !s.includes('ashfoxMulMat4Vec4'));
  }
}

// 2. Real Chrome WebGL2 execution of shipped terrainPom.core.glsl + Three.js POM & flora binding.
registerTest(
  (async () => {
    const scalarProbes = [
      `vec4(ashfoxPomTransmission(2.0, 1.0, -1.0), ashfoxPomTransmission(2.0, 1.0, 0.0), ashfoxPomTransmission(2.0, 0.0, 1.0), ashfoxPomTransmission(2.0, 1.0, 1.0))`,
      `vec4(ashfoxPomDepth(0.05, 0.1), ashfoxPomDepth(0.05, 0.35), ashfoxPomAo(1.0), ashfoxPomAo(0.0))`,
      `vec4(ashfoxPomDirectCrevice(1.0, 0.1), ashfoxPomDirectCrevice(1.0, 1.0), ashfoxPomDirectCrevice(0.0, -0.2), ashfoxPomDirectCrevice(0.0, 0.0))`,
      `vec4(ashfoxPomDirectCrevice(0.0, 0.05), ashfoxPomDirectCrevice(0.0, 1.0), ashfoxPomDirectCrevice(0.44, 0.15), ashfoxPomDirectCrevice(0.44, 0.8))`,
    ];
    const clampProbes = [-2, 0, 1].map(
      (tile) =>
        `vec4(ashfoxPomClamp(vec2(${gf(tile + 0.5)},${gf(tile + 0.5)}),vec2(0.02,0.02),0.05,vec4(${gf(tile)},${gf(tile)},${gf(tile + 0.9999)},${gf(tile + 0.9999)})),${gf(tile)},${gf(tile + 0.5)})`,
    );
    const postProbes = [
      `vec4(ashfoxPostSsrWeight(0.85, 0.0, 0.0, 0.7), ashfoxPostSsrWeight(0.85, 1.0, 0.0, 0.7), ashfoxPostSsrHitValid(10.0, 10.2, 0.5, -0.5), ashfoxPostSsrHitValid(10.0, 12.0, 0.5, -0.5))`,
      `vec4(ashfoxPostBloomThreshold(vec3(0.2), 0.72, 0.35).r, ashfoxPostBloomThreshold(vec3(2.0), 0.72, 0.35).r, ashfoxPostHistoryWeight(10.0, 15.0, 0.1, 1.0), ashfoxPostHistoryWeight(10.0, 10.1, 0.1, 1.0))`,
      `vec4(ashfoxPostAgxLinear(vec3(0.18), 1.0).r, ashfoxPostAgxLinear(vec3(1.0), 1.0).r, ashfoxPostAgxLinear(vec3(4.0), 1.0).r, ashfoxPostAgxLinear(vec3(16.0), 1.0).r)`,
      `vec4(ashfoxPostClipAabb(vec3(0.1), vec3(0.3), vec3(1.0, 0.2, 0.2)), 1.0)`,
      `vec4(ashfoxPostAdaptEv(2.0, -2.0, 0.5, 1.8, 0.6, -4.0, 4.0), ashfoxPostAdaptEv(-2.0, 2.0, 0.5, 1.8, 0.6, -4.0, 4.0), ashfoxPostTaaAlpha(0.08, 0.0, 0.0, 10.0, 20.0, 1.0, 1.0, 1.0, 0), ashfoxPostTaaAlpha(0.08, 0.65, 0.0, 10.0, 10.0, 1.0, 1.0, 1.0, 0))`,
      `vec4(ashfoxPostMotionUv(vec4(0.0, 0.0, 0.5, 1.0), vec4(0.2, -0.4, 0.5, 1.0)), ashfoxPostTargetEv(log(0.18), 0.18, 0.0, -4.0, 4.0), ashfoxPostTargetEv(10.0, 0.18, 0.0, -4.0, 4.0))`,
    ];
    const pomGlsl = emitGlslCore('noise', 'surface', 'terrainPom');
    const [sRows, cRows, pRows] = await runWebgl2Probes([
      {
        label: 'sdkparity-pom-scalar',
        glsl: pomGlsl,
        main: probeSwitch(scalarProbes),
        count: scalarProbes.length,
      },
      {
        label: 'sdkparity-pom-clamp',
        glsl: pomGlsl,
        main: probeSwitch(clampProbes),
        count: clampProbes.length,
      },
      {
        label: 'sdkparity-post-vectors',
        glsl: emitGlslCore('post'),
        main: probeSwitch(postProbes),
        count: postProbes.length,
      },
    ]);
    assert.deepEqual(sRows![0]!.slice(0, 3), [1, 1, 1]);
    assert.ok(Math.abs(sRows![0]![3]! - 0.4) < 1e-5);
    assert.equal(sRows![1]![0], 0);
    assert.ok(Math.abs(sRows![1]![2]! - 1.0) < 1e-5);
    assert.ok(Math.abs(sRows![1]![3]! - 0.15) < 1e-5);
    assert.deepEqual(sRows![2], [1, 1, 1, 1]);
    const [deepGrazing, deepOverhead, mortarGrazing, mortarOverhead] = sRows![3]!;
    assert.ok(deepGrazing! >= 0.55 && deepGrazing! < deepOverhead! && deepOverhead! < 1.0);
    assert.ok(mortarGrazing! > 0.7 && mortarGrazing! < mortarOverhead! && mortarOverhead! < 1.0);
    for (const [hx, hy, tile, orig] of cRows!) {
      assert.ok(Math.abs(hx! - orig!) <= 0.0501 && Math.abs(hy! - orig!) <= 0.0501);
      assert.equal(Math.floor(hx!), Math.round(tile!));
    }

    const compiled = await runBrowserModule<{
      readonly threwBadDepth: boolean;
      readonly glErr: number;
    }>(`
      import * as THREE from 'three';
      import { LOOK_QUALITY_TIERS, type LookQualityTier } from './packages/library/sdk/spec/look';
      import { POM_BOUNDS_ATTRIBUTE } from './packages/library/sdk/spec/surface';
      import { bindWorldRootPom, bindChunkFloraMeshes, floraCoverage } from './packages/library/sdk/three/adapters/v185';
      export async function run() {
        const renderer = new THREE.WebGLRenderer({ antialias: false });
        renderer.setSize(8, 8, false);
        renderer.debug.onShaderError = (gl, _p, vs, fs) => { throw new Error('Shader error: ' + gl.getShaderInfoLog(vs) + ' ' + gl.getShaderInfoLog(fs)); };
        const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
        cam.position.set(0, 0, 4);
        let threwBadDepth = false;
        try {
          for (const tier of Object.keys(LOOK_QUALITY_TIERS) as LookQualityTier[]) {
            const map = new THREE.DataTexture(new Uint8Array(64).fill(180), 4, 4);
            map.needsUpdate = true;
            const mat = new THREE.MeshPhysicalMaterial({ map, roughnessMap: map });
            mat.userData.ashfoxTerrainArray = { cols: 2, rows: 2, tilePx: 2, layerCount: 2, pomDepthM: [0.05, 0.015] };
            const mesh = new THREE.Mesh(new THREE.BoxGeometry(), mat);
            const scene = new THREE.Scene(); scene.add(new THREE.DirectionalLight(0xffffff, 1)); scene.add(mesh);
            bindWorldRootPom(mesh, mesh, { quality: tier });
            renderer.render(scene, cam);
            mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose(); map.dispose();

            // Atlas-array structure route (ASHFOX_ATLAS_COUNT) and standalone atlas POM route (USE_AOMAP).
            for (const withLayers of [true, false]) {
              const amap = new THREE.DataTexture(new Uint8Array(64).fill(180), 4, 4);
              amap.needsUpdate = true;
              const amat = new THREE.MeshStandardMaterial({ map: amap, roughnessMap: amap, aoMap: amap });
              amat.userData.pomDepthM = 0.04;
              if (withLayers) {
                amat.userData.ashfoxTerrainArray = {
                  layers: [{ variation: 'none', surfaceClass: 'stone', borderLayer: -1, connectClass: 0, weatheringClass: 'none' }],
                  rects: [[0, 0, 1, 1]],
                };
              }
              const ageo = new THREE.BoxGeometry();
              ageo.setAttribute('uv1', ageo.getAttribute('uv').clone());
              ageo.setAttribute(POM_BOUNDS_ATTRIBUTE.toLowerCase(), new THREE.Uint16BufferAttribute(new Uint16Array(ageo.getAttribute('position').count * 4), 4, true));
              const amesh = new THREE.Mesh(ageo, amat);
              const ascene = new THREE.Scene(); ascene.add(new THREE.DirectionalLight(0xffffff, 1)); ascene.add(amesh);
              bindWorldRootPom(amesh, amesh, { quality: tier });
              renderer.render(ascene, cam);
              ageo.dispose(); (amesh.material as THREE.Material).dispose(); amat.dispose(); amap.dispose();
            }
          }
          try {
            const map = new THREE.DataTexture(new Uint8Array(64), 4, 4);
            const mat = new THREE.MeshPhysicalMaterial({ map, roughnessMap: map });
            mat.userData.ashfoxTerrainArray = { cols: 2, rows: 2, tilePx: 2, layerCount: 2, pomDepthM: [0.0501, 0.015] };
            bindWorldRootPom(new THREE.Mesh(new THREE.BoxGeometry(), mat), new THREE.Group(), { quality: 'high' });
          } catch (err) { threwBadDepth = /Invalid terrain layer relief depths/.test(String(err)); }

          const env = { windSpeed: 1, sunColor: { value: new THREE.Color(1, 0.6, 0.25) }, alphaToCoverage: floraCoverage(LOOK_QUALITY_TIERS.high, 2) };
          const mat = new THREE.MeshStandardMaterial({ alphaTest: 0.5, name: 'world_leaf_block' });
          mat.userData.ashfoxFlora = { windSway: true, swayAmplitude: 0.1 };
          mat.userData.ashfoxSss = { grid: [2, 1], transmission: [0.125, 0.75] };
          const mesh = new THREE.Mesh(new THREE.BoxGeometry(), mat);
          const scene = new THREE.Scene(); scene.add(mesh);
          bindChunkFloraMeshes(mesh, { value: 0 }, new Map(), undefined, env);
          renderer.render(scene, cam);
          mesh.customDepthMaterial?.dispose(); mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose(); mat.dispose();
          return { threwBadDepth, glErr: renderer.getContext().getError() };
        } finally { renderer.dispose(); renderer.forceContextLoss(); }
      }
    `);
    const [p0, p1, p2, p3, p4, p5] = pRows!;
    assert.ok(p0![0]! < 0.01 && p0![1]! > 0.2 && p0![2] === 1 && p0![3] === 0);
    assert.ok(p1![0] === 0 && p1![1]! > 1 && p1![2] === 1 && Math.abs(p1![3]! - 0.1) < 1e-5);
    assert.ok(p2!.every((v, i) => v > 0.1 && v <= 1 && (i === 0 || v > p2![i - 1]!)));
    assert.ok(p3![0]! <= 0.301 && p3![0]! >= 0.099);
    assert.ok(Math.abs(p4![0]! - post.adaptExposureEv(2, -2, 0.5)) < 1e-4);
    assert.ok(Math.abs(p4![1]! - post.adaptExposureEv(-2, 2, 0.5)) < 1e-4);
    assert.ok(p4![2] === 1 && Math.abs(p4![3]! - 0.65) < 1e-5);
    assert.ok(Math.abs(p5![0]! - 0.1) < 1e-5 && Math.abs(p5![1]! + 0.2) < 1e-5);
    assert.ok(Math.abs(p5![2]!) < 1e-4 && p5![3] === -4);

    assert.equal(compiled.glErr, 0);
    assert.equal(compiled.threwBadDepth, true);
    console.log('sdkparity: cross-engine parity & real WebGL2 POM/flora/post verified');
  })(),
);
