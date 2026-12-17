import { testLayer } from '../support/atlas';
import { testSurfaceCatalog } from '../support/look';
import {
  emitGlslCore,
  gf,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
} from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { SURFACE_CLASSES } from '../../../../packages/library/sdk/spec/surface';
import {
  ASHFOX_SURFACE_CLASS_COUNT,
  ASHFOX_SURFACE_CLASS_UNIFORMS,
  MAX_ASHFOX_SURFACE_LAYERS,
  bindWorldRootPom,
  packTerrainSurfaceLayerUniforms,
  resolveAshfoxTerrainArray,
  terrainSurfaceClassIndex,
  terrainVariationToMask,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { generateAllRuntimeSdks } from '../../src';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';

const testLayers = sourceTable(testSurfaceCatalog).layers;

// 1. Pure data: quality tier budgets, optical class table, layer packing, per-world sharing & SDK emit.
for (const [tier, fade] of [
  ['ultra', 24],
  ['high', 16],
  ['balanced', 8],
  ['mobile', 0],
] as const) {
  const spec = LOOK_QUALITY_TIERS[tier as LookQualityTier];
  assert.equal(spec.surfaceClearcoat, tier === 'high' || tier === 'ultra');
  assert.equal(spec.surfaceBevel, tier !== 'mobile');
  assert.equal(spec.surfaceBorders, tier !== 'mobile');
  assert.equal(spec.surfaceWeathering, tier !== 'mobile');
  assert.equal(spec.surfaceVariation, true, `${tier} surfaceVariation`);
  assert.equal(spec.surfaceDetailFadeM, fade, `${tier} surfaceDetailFadeM`);
}

assert.equal(ASHFOX_SURFACE_CLASS_UNIFORMS.length, ASHFOX_SURFACE_CLASS_COUNT);
(Object.keys(SURFACE_CLASSES) as (keyof typeof SURFACE_CLASSES)[]).forEach((id, idx) => {
  assert.equal(terrainSurfaceClassIndex(id), idx);
  const spec = SURFACE_CLASSES[id];
  assert.deepEqual(ASHFOX_SURFACE_CLASS_UNIFORMS[idx]!.toArray(), [
    spec.f0 === 'albedo' ? -1 : spec.f0,
    spec.microRoughnessAmp,
    spec.clearcoat,
    spec.clearcoatRoughness,
  ]);
});
assert.equal(SURFACE_CLASSES.ceramic_tile.f0, 0.05);
for (const [v, mask] of [
  ['none', 0],
  ['rot4', 1],
  ['mirror', 2],
  ['offset', 4],
] as const) {
  assert.equal(terrainVariationToMask(v), mask);
}
const full = Array.from({ length: 255 }, (_, index) => ({
  ...testLayers[0]!,
  borderLayer: index,
}));
assert.deepEqual(
  packTerrainSurfaceLayerUniforms(full).map((v) => v.z),
  full.map((v) => v.borderLayer),
);
assert.throws(() => packTerrainSurfaceLayerUniforms([...full, full[0]!]), /255/);
const packedLayers = packTerrainSurfaceLayerUniforms(testLayers);
assert.equal(packedLayers.length, MAX_ASHFOX_SURFACE_LAYERS);
const curb = testLayer('curb_stone');
for (const [slot, expected] of [
  ['cobble_road', [1, terrainSurfaceClassIndex('cobble'), -1, 2]],
  ['asphalt_road', [4, terrainSurfaceClassIndex('stone'), curb, 2]],
  ['sidewalk_paver', [2, terrainSurfaceClassIndex('ceramic_tile'), curb, 2]],
  ['asphalt_lane_dashed', [0, terrainSurfaceClassIndex('stone'), curb, 2]],
] as const) {
  assert.deepEqual(packedLayers[testLayer(slot)]!.toArray(), [...expected]);
}
assert.deepEqual(packedLayers[testLayers.length]!.toArray(), [0, 0, -1, 0]);
const none = testLayers[testLayer('bridge_timber')]!;
assert.equal(terrainVariationToMask(none.variation), 0);
assert.ok(SURFACE_CLASSES[none.surfaceClass].microRoughnessAmp > 0);

{
  const makeAtlas = () => {
    const tex = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(180), 4, 4);
    tex.needsUpdate = true;
    return tex;
  };
  const arrMeta = {
    cols: 2,
    rows: 1,
    tilePx: 2,
    layerCount: 2,
    pomDepthM: [0.03, 0.03],
    layers: [testLayers[testLayer('cobble_road')]!, testLayers[testLayer('bridge_timber')]!],
  };
  const cacheKeys = new Set<string>();
  for (const tier of ['ultra', 'high', 'balanced', 'mobile'] as const) {
    const worldRoot = new THREE.Group();
    const chunkA = new THREE.Group();
    const chunkB = new THREE.Group();
    const matA = new THREE.MeshStandardMaterial({
      name: 'world_terrain',
      map: makeAtlas(),
    });
    const matB = new THREE.MeshStandardMaterial({
      name: 'world_terrain',
      map: makeAtlas(),
    });
    matA.userData.ashfoxTerrainArray = arrMeta;
    matB.userData.ashfoxTerrainArray = {
      ...arrMeta,
      layers: [...arrMeta.layers],
    };
    const meshA = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), matA);
    const meshB = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), matB);
    chunkA.add(meshA);
    chunkB.add(meshB);
    worldRoot.add(chunkA, chunkB);
    bindWorldRootPom(chunkA, worldRoot, { quality: tier });
    bindWorldRootPom(chunkB, worldRoot, { quality: tier });
    assert.ok(meshA.material instanceof THREE.MeshPhysicalMaterial, `${tier} chunkA is physical`);
    assert.ok(meshB.material instanceof THREE.MeshPhysicalMaterial, `${tier} chunkB is physical`);
    const bundleA = resolveAshfoxTerrainArray(meshA.material, worldRoot)!;
    const bundleB = resolveAshfoxTerrainArray(meshB.material, worldRoot)!;
    assert.equal(bundleA.surfaceLayers, bundleB.surfaceLayers, `${tier} reuses surfaceLayers`);
    const key = meshA.material.customProgramCacheKey();
    cacheKeys.add(key);
    assert.equal(meshB.material.customProgramCacheKey(), key, `${tier} shares program key`);
    meshA.geometry.dispose();
    meshB.geometry.dispose();
    meshA.material.dispose();
    meshB.material.dispose();
  }
  assert.equal(cacheKeys.size, 4, 'strictly one program cache key per quality tier');
  const physical = new THREE.MeshPhysicalMaterial({
    map: makeAtlas(),
    clearcoat: 1,
  });
  physical.userData.ashfoxTerrainArray = arrMeta;
  const authored = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), physical);
  bindWorldRootPom(authored, authored, { quality: 'high' });
  assert.equal(authored.material, physical);
  assert.equal(physical.clearcoat, 0);
  authored.geometry.dispose();
  physical.dispose();
}

{
  const threeTs = generateAllRuntimeSdks(['world.demo']).three[0]!.content;
  for (const symbol of [
    'SURFACE_CLASSES',
    'SURFACE_TUNING',
    'ASHFOX_SURFACE_CLASS_UNIFORMS',
    'packTerrainSurfaceLayerUniforms',
    'ashfoxStochasticUv',
    'ashfoxMacroVariation',
    'ashfoxDetailSurface',
  ]) {
    assert.ok(threeTs.includes(symbol), `generated Three.js SDK includes ${symbol}`);
  }
}

// 2. Real Chrome WebGL2 execution of shipped surface kernels (hash, UV, derivatives, edge blend, macro, detail)
//    plus full Three.js MeshPhysicalMaterial shader compile & pixel readback across all 4 quality tiers.
const runSurfaceWebgl = async (): Promise<void> => {
  const dx = [0.037, -0.011] as const;
  const dy = [0.014, 0.049] as const;
  const [rampA, rampB, eps] = [0.6, -0.35, 1e-3];
  const orientProbes: string[] = [];
  for (let turn = 0; turn < 4; turn += 1) {
    for (const mirrorBit of [0, 4]) {
      const h = `${turn | mirrorBit}u`;
      orientProbes.push(
        `vec4(ashfoxUvLinear(vec2(${gf(dx[0])}, ${gf(dx[1])}), ${h}, 3u, 0.0), ashfoxUvLinear(vec2(${gf(dy[0])}, ${gf(dy[1])}), ${h}, 3u, 0.0))`,
        `vec4(ashfoxUvLinear(vec2(1.0, 0.0), ${h}, 3u, 0.0), ashfoxUvLinear(vec2(0.0, 1.0), ${h}, 3u, 0.0))`,
        `vec4(dot(vec2(${gf(rampA)}, ${gf(rampB)}), ashfoxStochasticUv(vec2(${gf(0.5 + eps)}, 0.5), ${h}, 3u)), dot(vec2(${gf(rampA)}, ${gf(rampB)}), ashfoxStochasticUv(vec2(${gf(0.5 - eps)}, 0.5), ${h}, 3u)), dot(vec2(${gf(rampA)}, ${gf(rampB)}), ashfoxStochasticUv(vec2(0.5, ${gf(0.5 + eps)}), ${h}, 3u)), dot(vec2(${gf(rampA)}, ${gf(rampB)}), ashfoxStochasticUv(vec2(0.5, ${gf(0.5 - eps)}), ${h}, 3u)))`,
      );
    }
  }
  orientProbes.push(
    `vec4(ashfoxStochasticUv(vec2(3.27, 7.81), 3735928559u, 0u), ashfoxUvLinear(vec2(${gf(dx[0])}, ${gf(dx[1])}), 3735928559u, 0u, 0.0))`,
    `vec4(ashfoxSurfaceMacroSignal(vec3(12.0, 2.0, 8.0), vec2(24.0, 96.0)), ashfoxSurfaceMacroSignal(vec3(45.0, 1.0, -30.0), vec2(24.0, 96.0)), ashfoxDetailSurface(vec3(4.3, 1.1, 7.7), 0.08, 0.25).xy)`,
  );

  // Edge blending helper using real GPU ashfoxBlockHash + ashfoxStochasticUv + ashfoxBlockBlend width (0.08).
  const blendHelper = `
float testLum(vec2 p) { return 0.5 + 0.25 * sin(6.2831853 * p.x) + 0.2 * sin(6.2831853 * p.y); }
float testSample(float u, float v, bool blend) {
  ivec3 cell = ivec3(int(floor(u)), 0, int(floor(v)));
  vec2 su = ashfoxStochasticUv(vec2(u, v), ashfoxBlockHash(cell), 4u);
  vec2 loc = vec2(u - float(cell.x), v - float(cell.z));
  float d = min(min(loc.x, 1.0 - loc.x), min(loc.y, 1.0 - loc.y));
  float w = blend ? smoothstep(0.0, 0.08, d) : 1.0;
  return mix(testLum(vec2(u, v)), testLum(su), w);
}`;
  const edgeProbes: string[] = [];
  const e = 0.0001;
  for (const alongX of [true, false]) {
    for (const edge of [-2, 1, 3]) {
      const call = (v: number, b: boolean) =>
        alongX ? `testSample(${gf(v)}, 0.43, ${b})` : `testSample(0.43, ${gf(v)}, ${b})`;
      edgeProbes.push(
        `vec4(abs(${call(edge - e, true)} - ${call(edge + e, true)}), max(abs(${call(edge - 3 * e, true)} - ${call(edge - e, true)}), abs(${call(edge + 3 * e, true)} - ${call(edge + e, true)})), abs(${call(edge - e, false)} - ${call(edge + e, false)}), 0.0)`,
      );
    }
  }

  const [oRows, eRows] = await runWebgl2Probes([
    {
      label: 'sdksurface-uv-orient',
      glsl: emitGlslCore('noise', 'surface'),
      main: probeSwitch(orientProbes),
      count: orientProbes.length,
    },
    {
      label: 'sdksurface-edge-blend',
      glsl: `${emitGlslCore('noise', 'surface')}\n${blendHelper}`,
      main: probeSwitch(edgeProbes),
      count: edgeProbes.length,
    },
  ]);

  const [baseLenX, baseLenY, baseDot] = [
    Math.hypot(dx[0], dx[1]),
    Math.hypot(dy[0], dy[1]),
    dx[0] * dy[0] + dx[1] * dy[1],
  ];
  for (let i = 0; i < 8; i += 1) {
    const [gx0, gx1, gy0, gy1] = oRows![i * 3]!;
    const [u0, u1, v0, v1] = oRows![i * 3 + 1]!;
    const [hxP, hxM, hyP, hyM] = oRows![i * 3 + 2]!;
    assert.ok(Math.abs(Math.hypot(gx0, gx1) - baseLenX) < 1e-5, `orient ${i} |gx|`);
    assert.ok(Math.abs(Math.hypot(gy0, gy1) - baseLenY) < 1e-5, `orient ${i} |gy|`);
    assert.ok(Math.abs(gx0 * gy0 + gx1 * gy1 - baseDot) < 1e-5, `orient ${i} dot`);
    const trueNx = -(hxP - hxM) / (2 * eps);
    const trueNy = -(hyP - hyM) / (2 * eps);
    assert.ok(Math.abs(-rampA * u0 - rampB * u1 - trueNx) < 2e-3, `orient ${i} TBN nx`);
    assert.ok(Math.abs(-rampA * v0 - rampB * v1 - trueNy) < 2e-3, `orient ${i} TBN ny`);
  }
  const idRow = oRows![24]!;
  assert.ok(Math.abs(idRow[0] - 3.27) < 1e-4 && Math.abs(idRow[1] - 7.81) < 1e-4);
  assert.ok(Math.abs(idRow[2] - dx[0]) < 1e-5 && Math.abs(idRow[3] - dx[1]) < 1e-5);
  const macroRow = oRows![25]!;
  assert.ok(macroRow[0] >= -1 && macroRow[0] <= 1 && macroRow[1] >= -1 && macroRow[1] <= 1);
  assert.ok(Number.isFinite(macroRow[2]) && Number.isFinite(macroRow[3]));
  for (const [borderStep, insideStep, unblendedStep] of eRows!) {
    assert.ok(borderStep < unblendedStep * 0.1, 'blend removes hash luminance jump');
    assert.ok(borderStep <= insideStep + 5e-4, 'edge tracks interior step');
  }

  // Real Three.js WebGL2 compilation & pixel readback across all 4 tiers + aerial composition.
  const pixels = await runBrowserModule<
    { readonly tier: string; readonly luma: number; readonly glErr: number }[],
    { readonly layers: readonly unknown[] }
  >(
    `
    import * as THREE from 'three';
    import {
      bindWorldRootPom,
      createAshfoxWorldAtmosphere,
    } from './packages/library/sdk/three/adapters/v185';
    export async function run(payload: { layers: unknown[] }) {
      const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(16, 16, false);
      renderer.debug.onShaderError = (gl, _p, vs, fs) => {
        throw new Error('Shader error: ' + gl.getShaderInfoLog(vs) + ' ' + gl.getShaderInfoLog(fs));
      };
      const gl = renderer.getContext();
      const out: { tier: string; luma: number; glErr: number }[] = [];
      try {
        for (const tier of ['ultra', 'high', 'balanced', 'mobile'] as const) {
          const scene = new THREE.Scene();
          const root = new THREE.Group();
          const atlas = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(200), 4, 4);
          atlas.needsUpdate = true;
          const mat = new THREE.MeshStandardMaterial({ name: 'world_terrain', map: atlas });
          mat.userData.ashfoxTerrainArray = {
            cols: 2, rows: 1, tilePx: 2, layerCount: 2,
            pomDepthM: [0.03, 0.03], layers: payload.layers,
          };
          const geo = new THREE.PlaneGeometry(4, 4);
          geo.setAttribute('ashfoxAtlasLayer', new THREE.Float32BufferAttribute([0, 0, 0, 0], 1));
          const mesh = new THREE.Mesh(geo, mat);
          root.add(mesh);
          scene.add(root);
          const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
          cam.position.set(0, 0, 3);
          cam.lookAt(0, 0, 0);
          bindWorldRootPom(root, root, { quality: tier });
          const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: tier });
          atmo.attach(root, cam);
          atmo.setEnabled(true);
          renderer.render(scene, cam);
          const buf = new Uint8Array(16 * 16 * 4);
          gl.readPixels(0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, buf);
          const center = (8 * 16 + 8) * 4;
          const luma = (buf[center]! + buf[center + 1]! + buf[center + 2]!) / 3;
          out.push({ tier, luma, glErr: gl.getError() });
          atmo.dispose();
          geo.dispose();
          (mesh.material as THREE.Material).dispose();
          atlas.dispose();
        }
        return out;
      } finally {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
    `,
    {
      layers: [testLayers[testLayer('cobble_road')]!, testLayers[testLayer('bridge_timber')]!],
    },
  );
  for (const row of pixels) {
    assert.equal(row.glErr, 0, `${row.tier} WebGL2 error`);
    assert.ok(
      row.luma > 5 && row.luma <= 255,
      `${row.tier} rendered visible terrain (${row.luma})`,
    );
  }
  console.log('sdksurface: spec tables + real WebGL2 surface kernels & 4-tier render verified');
};

registerTest(runSurfaceWebgl());
