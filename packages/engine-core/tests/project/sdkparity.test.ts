import './ambientpacking';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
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
    const pomGlsl = emitGlslCore('noise', 'surface', 'terrainPom');
    const [sRows, cRows] = await runWebgl2Probes([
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
    assert.equal(compiled.glErr, 0);
    assert.equal(compiled.threwBadDepth, true);
    console.log('sdkparity: cross-engine parity & real WebGL2 POM/flora verified');
  })(),
);
