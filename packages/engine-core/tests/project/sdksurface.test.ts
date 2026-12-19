import assert from 'node:assert/strict';
import {
  ASHFOX_SURFACE_CLASS_UNIFORMS,
  packTerrainSurfaceLayerUniforms,
  terrainSurfaceClassIndex,
  terrainVariationToMask,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { nativeSurface, surfaceIds, surfaceVariation } from '../../src/sdk/nativeSurface';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { testLayer } from '../support/atlas';
import {
  emitGlslCore,
  gf,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
} from '../support/chromeHarness';
import { testSurfaceCatalog } from '../support/look';
import { registerTest } from '../support/pending';

const testLayers = sourceTable(testSurfaceCatalog).layers;

// 1. Layer budget boundary (<= 255 layers) and pre-change surface contract table.
const full = Array.from({ length: 255 }, (_, index) => ({
  ...testLayers[0]!,
  borderLayer: index,
}));
assert.equal(packTerrainSurfaceLayerUniforms(full).length, 255);
assert.throws(() => packTerrainSurfaceLayerUniforms([...full, full[0]!]), /255/);

const expectedClasses = [
  ['stone', 0, [0.04, 0.1, 0, 0.8], 0],
  ['brick', 1, [0.04, 0.1, 0, 0.8], 1],
  ['cobble', 2, [0.04, 0.12, 0, 0.7], 0],
  ['plaster', 3, [0.03, 0.06, 0, 0.9], 2],
  ['wood', 4, [0.04, 0.08, 0.05, 0.6], 2],
  ['metal', 5, [-1, 0.04, 0.2, 0.3], 1],
  ['glass', 6, [0.04, 0, 0.6, 0.08], 4],
  ['ceramic_tile', 7, [0.05, 0.03, 0.35, 0.25], 3],
  ['soil', 8, [0.02, 0.12, 0, 1], 2],
  ['foliage', 9, [0.04, 0.04, 0.1, 0.5], 4],
] as const;
const f = (n: number) => (Number.isInteger(n) ? `${n}.0` : String(n));
const gd = nativeSurface('gdshader');
const hlsl = nativeSurface('hlsl');
assert.deepEqual(
  surfaceIds,
  expectedClasses.map(([id]) => id),
);
assert.equal(ASHFOX_SURFACE_CLASS_UNIFORMS.length, expectedClasses.length);
for (const [id, index, vec, climate] of expectedClasses) {
  assert.equal(terrainSurfaceClassIndex(id), index);
  const u = ASHFOX_SURFACE_CLASS_UNIFORMS[index]!;
  assert.deepEqual([u.x, u.y, u.z, u.w], [...vec]);
  const line = `if (id == ${index}) { climate = ${climate}; return vec4(${vec.map(f).join(', ')}); }`;
  assert.ok(gd.includes(line), `gdshader ${id}`);
  assert.ok(hlsl.includes(line.replace('vec4(', 'float4(')), `hlsl ${id}`);
}
for (const bad of [undefined, 'bogus', 'toString'] as const) {
  assert.equal(terrainSurfaceClassIndex(bad as never), 0);
  assert.equal(terrainVariationToMask(bad as never), 0);
}
const expectedMasks = { none: 0, rot4: 1, mirror: 2, offset: 4 } as const;
assert.deepEqual(surfaceVariation, expectedMasks);
for (const [variation, mask] of Object.entries(expectedMasks) as [
  keyof typeof expectedMasks,
  number,
][]) {
  assert.equal(terrainVariationToMask(variation), mask);
  for (const wet of [false, true]) {
    for (const snow of [false, true]) {
      for (const triplanar of [false, true]) {
        const [packed, pad] = packTerrainSurfaceLayerUniforms([
          {
            wet,
            snow,
            triplanar,
            variation,
            surfaceClass: 'metal',
            borderLayer: wet ? 3 : Number.NaN,
            connectClass: snow ? 7 : Number.POSITIVE_INFINITY,
          },
        ]);
        const expectedFlags = mask | (wet ? 0 : 8) | (snow ? 0 : 16) | (triplanar ? 32 : 0);
        assert.deepEqual(
          [packed!.x, packed!.y, packed!.z, packed!.w],
          [expectedFlags, 5, wet ? 3 : -1, snow ? 7 : 0],
        );
        assert.deepEqual([pad!.x, pad!.y, pad!.z, pad!.w], [0, 0, -1, 0]);
      }
    }
  }
}

// 2. Real Chrome WebGL2 execution of shipped surface kernels + 4-tier Three.js shader compile & readback.
registerTest(
  (async () => {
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
    const blendHelper = `
float testLum(vec2 p) { return 0.5 + 0.25 * sin(6.2831853 * p.x) + 0.2 * sin(6.2831853 * p.y); }
float testSample(float u, float v, bool blend) {
  ivec3 cell = ivec3(int(floor(u)), 0, int(floor(v)));
  vec2 su = ashfoxStochasticUv(vec2(u, v), ashfoxBlockHash(cell), 4u);
  vec2 loc = vec2(u - float(cell.x), v - float(cell.z));
  float d = min(min(loc.x, 1.0 - loc.x), min(loc.y, 1.0 - loc.y));
  return mix(testLum(vec2(u, v)), testLum(su), blend ? smoothstep(0.0, 0.08, d) : 1.0);
}`;
    const e = 0.0001;
    const edgeProbes = [-2, 1, 3].map(
      (edge) =>
        `vec4(abs(testSample(${gf(edge - e)}, 0.43, true) - testSample(${gf(edge + e)}, 0.43, true)), max(abs(testSample(${gf(edge - 3 * e)}, 0.43, true) - testSample(${gf(edge - e)}, 0.43, true)), abs(testSample(${gf(edge + 3 * e)}, 0.43, true) - testSample(${gf(edge + e)}, 0.43, true))), abs(testSample(${gf(edge - e)}, 0.43, false) - testSample(${gf(edge + e)}, 0.43, false)), 0.0)`,
    );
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
      assert.ok(Math.abs(Math.hypot(gx0, gx1) - baseLenX) < 1e-5);
      assert.ok(Math.abs(Math.hypot(gy0, gy1) - baseLenY) < 1e-5);
      assert.ok(Math.abs(gx0 * gy0 + gx1 * gy1 - baseDot) < 1e-5);
      assert.ok(Math.abs(-rampA * u0 - rampB * u1 + (hxP - hxM) / (2 * eps)) < 2e-3);
      assert.ok(Math.abs(-rampA * v0 - rampB * v1 + (hyP - hyM) / (2 * eps)) < 2e-3);
    }
    for (const [borderStep, insideStep, unblendedStep] of eRows!) {
      assert.ok(borderStep < unblendedStep * 0.1 && borderStep <= insideStep + 5e-4);
    }

    const pixels = await runBrowserModule<
      { readonly tier: string; readonly luma: number; readonly glErr: number }[],
      { readonly layers: readonly unknown[] }
    >(
      `
      import * as THREE from 'three';
      import { bindWorldRootPom, createAshfoxWorldAtmosphere } from './packages/library/sdk/three/adapters/v185';
      export async function run(payload: { layers: unknown[] }) {
        const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
        renderer.setSize(16, 16, false);
        renderer.debug.onShaderError = (gl, _p, vs, fs) => { throw new Error('Shader error: ' + gl.getShaderInfoLog(vs) + ' ' + gl.getShaderInfoLog(fs)); };
        const gl = renderer.getContext();
        const out: { tier: string; luma: number; glErr: number }[] = [];
        try {
          for (const tier of ['ultra', 'high', 'balanced', 'mobile'] as const) {
            const scene = new THREE.Scene(), root = new THREE.Group();
            const atlas = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(200), 4, 4);
            atlas.needsUpdate = true;
            const mat = new THREE.MeshStandardMaterial({ name: 'world_terrain', map: atlas });
            mat.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, pomDepthM: [0.03, 0.03], layers: payload.layers };
            const geo = new THREE.PlaneGeometry(4, 4);
            geo.setAttribute('ashfoxAtlasLayer', new THREE.Float32BufferAttribute([0, 0, 0, 0], 1));
            const mesh = new THREE.Mesh(geo, mat);
            root.add(mesh); scene.add(root);
            const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
            cam.position.set(0, 0, 3); cam.lookAt(0, 0, 0);
            bindWorldRootPom(root, root, { quality: tier });
            const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: tier });
            atmo.attach(root, cam); atmo.setEnabled(true);
            renderer.render(scene, cam);
            const buf = new Uint8Array(16 * 16 * 4);
            gl.readPixels(0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, buf);
            const c = (8 * 16 + 8) * 4;
            out.push({ tier, luma: (buf[c]! + buf[c + 1]! + buf[c + 2]!) / 3, glErr: gl.getError() });
            atmo.dispose(); geo.dispose(); (mesh.material as THREE.Material).dispose(); atlas.dispose();
          }
          return out;
        } finally { renderer.dispose(); renderer.forceContextLoss(); }
      }
      `,
      { layers: [testLayers[testLayer('cobble_road')]!, testLayers[testLayer('bridge_timber')]!] },
    );
    for (const row of pixels) {
      assert.equal(row.glErr, 0, `${row.tier} WebGL2 error`);
      assert.ok(row.luma > 5 && row.luma <= 255);
    }
    console.log('sdksurface: real WebGL2 surface kernels & 4-tier render verified');
  })(),
);
