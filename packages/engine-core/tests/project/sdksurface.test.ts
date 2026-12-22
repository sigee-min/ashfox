import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ART_DIRECTION_BOUNDS } from '../../../library/sdk/spec/artDirection';
import {
  ASHFOX_SURFACE_CLASS_UNIFORMS,
  packTerrainSurfaceLayerUniforms,
  terrainSurfaceClassIndex,
  terrainVariationToMask,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { generateRuntimeSdk } from '../../src/index';
import { bakeSurfaceTexture } from '../../src/index';
import { nativeSurface, surfaceIds, surfaceVariation } from '../../src/sdk/nativeSurface';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { readRecordModule, type RecordEntry } from '../../src/project/stdlib/records';
import { DEFAULT_ASHFOX_SETTINGS, resolveSettings } from '../../src/settings';
import { terrainAtlasSpec } from '../../src/export/targets/gltf/world/worldAtlasSpec';
import { surfaceSampler } from '../../src/textures/surface/surfaceField';
import { bakePbrSurfaceTile } from '../../src/textures/surface/pbrPack';
import { tileSurfaceNormals } from '../../src/textures/surface/normals';
import {
  bindMaterialProfile,
  classifyMaterialSymmetry,
  sampleMicroRelief,
} from '../../src/textures/surface/materials/shared';
import { srgbChannelToLinear, srgbFromHex, toLinear } from '../../src/textures/colorSpace';
import { writeSobelNormal } from '../../src/textures/procedural/noise';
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
  ['wood', 4, [0.04, 0.08, 0, 0.6], 2],
  ['metal', 5, [-1, 0.04, 0.2, 0.3], 1],
  ['glass', 6, [0.04, 0, 0.6, 0.08], 4],
  ['ceramic_tile', 7, [0.05, 0.03, 0, 0.25], 3],
  ['soil', 8, [0.02, 0.12, 0, 1], 2],
  ['foliage', 9, [0.04, 0.04, 0, 0.5], 4],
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
    const f32 = `${64 | (128 << 7) | (230 << 15)}u`;
    const poolProbes = [
      `vec4(ashfoxPomBasinPotential(1.0, 0u), ashfoxPomBasinPotential(0.75, ${f32}), ashfoxSurfacePorosity(${f32}, 0.0), ashfoxSurfacePuddleAffinity(${f32}, 0.0))`,
      `vec4(ashfoxPooledPuddleCoverage(0.0, 1.0, 0.2, 1.0, 1.0, 1.0), ashfoxPooledPuddleCoverage(0.8, 0.9, 0.2, 0.0, 1.0, 1.0), ashfoxPooledPuddleCoverage(0.8, 0.9, 0.2, 0.4, 0.8, 1.0), ashfoxPooledPuddleCoverage(0.8, 0.9, 0.2, 1.0, 0.8, 1.0))`,
      `vec4(ashfoxPooledPuddleCoverage(0.8, 0.9, 0.9, 0.8, 0.8, 1.0), ashfoxPooledPuddleCoverage(0.8, 0.9, 0.1, 0.8, 0.8, 1.0), ashfoxPomGrazingShadowFade(0.05, 0.5), ashfoxPomGrazingShadowFade(0.5, 0.5))`,
      `vec4(ashfoxPomDeepShadow(0.4, 0.7, 0.2, 1.0), ashfoxPomDeepShadow(1.0, 0.0, 0.5, 1.0), ashfoxPomBacklitRim(normalize(vec3(0.0, 0.9, 0.4)), vec3(0.0, 0.1, -0.99), vec3(0.0, 0.1, 0.99), 0.92, 1.0), ashfoxPomBacklitRim(normalize(vec3(0.0, 0.9, 0.4)), vec3(0.0, 0.1, -0.99), vec3(0.0, 0.1, 0.99), 0.1, 1.0))`,
    ];
    const [oRows, eRows, pRows] = await runWebgl2Probes([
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
      {
        label: 'sdksurface-3033-pool',
        glsl: emitGlslCore('noise', 'surface', 'terrainPom'),
        main: probeSwitch(poolProbes),
        count: 4,
      },
    ]);
    const [a, b, c, d] = pRows!;
    assert.equal(a![0], 0, 'legacy normal.a=255 must yield basin potential 0');
    assert.ok(Math.abs(a![1]! - 0.75) < 1e-4 && Math.abs(a![2]! - 128 / 255) < 1e-3);
    assert.ok(Math.abs(a![3]! - 230 / 255) < 1e-3 && b![0] === 0 && b![1] === 0);
    assert.ok(b![3]! >= b![2]! && b![3]! > 0.2 && c![1]! >= c![0]! && c![2]! === 0);
    assert.ok(c![3]! > 0.9 && d![0]! < 0.35 && d![0]! >= 0.18 && d![1] === 1);
    assert.ok(d![2]! > 0.05 && d![2]! <= 0.42 && d![3]! === 0);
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
      {
        readonly tier: string;
        readonly luma: number;
        readonly glErr: number;
        readonly k?: number[];
        readonly m?: number[];
      }[],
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
        const out: { tier: string; luma: number; glErr: number; k?: number[]; m?: number[] }[] = [];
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
          const id = new ImageData(new Uint8ClampedArray([128,200,255,0,90,175,240,1]), 2, 1);
          const nTex = new THREE.Texture(await createImageBitmap(id, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })); nTex.needsUpdate = true;
          const bTex = new THREE.DataTexture(new Uint8Array(8).fill(200), 2, 1); bTex.needsUpdate = true;
          const r2 = new THREE.Group(); const m2 = new THREE.MeshStandardMaterial({ name: 't', map: bTex, normalMap: nTex });
          m2.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 1, layerCount: 2, atlasVersion: 2, hasBasinPotential: true, pomDepthM: [0.03, 0.03], layers: payload.layers };
          r2.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), m2)); bindWorldRootPom(r2, r2, { quality: 'high' });
          const nArr = (r2.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).get('terrain_normal|2|2|1|0')!;
          const ns = new THREE.Scene(); ns.add(r2); const nc = new THREE.PerspectiveCamera(50, 1, 0.1, 10); nc.position.z = 3;
          renderer.render(ns, nc);
          const gl2 = gl as WebGL2RenderingContext;
          const nGlTex = (renderer.properties.get(nArr) as { __webglTexture: WebGLTexture }).__webglTexture;
          const rf = gl2.createFramebuffer()!; gl2.bindFramebuffer(gl2.FRAMEBUFFER, rf);
          const pxOut: number[] = [];
          for (let l = 0; l < 2; l += 1) {
            gl2.framebufferTextureLayer(gl2.FRAMEBUFFER, gl2.COLOR_ATTACHMENT0, nGlTex, 0, l);
            const tmp = new Uint8Array(4); gl2.readPixels(0, 0, 1, 1, gl2.RGBA, gl2.UNSIGNED_BYTE, tmp); pxOut.push(...tmp);
          }
          gl2.bindFramebuffer(gl2.FRAMEBUFFER, null); gl2.deleteFramebuffer(rf);
          out[0]!.k = pxOut;
          nTex.dispose(); bTex.dispose(); nArr.dispose();
          const ms = new THREE.Scene(), mc = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 10);
          mc.position.set(0, -1, 1); mc.lookAt(0, 0, 0);
          const ml = new THREE.DirectionalLight(0xffffff, 0.15); ml.position.set(0, 1, 1); ms.add(ml);
          const mkOrm = (swap: boolean) => { const t = new THREE.DataTexture(new Uint8Array(swap ? [255,102,255,255, 255,102,0,255] : [255,102,0,255, 255,102,255,255]), 2, 1); t.needsUpdate = true; return t; };
          const mm = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 1, roughnessMap: mkOrm(false), metalnessMap: mkOrm(false) });
          const plane = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mm); ms.add(plane);
          const sample = (swap: boolean, lx: number, ly: number, lz: number) => {
            mm.metalnessMap?.dispose(); mm.metalnessMap = mkOrm(swap); mm.needsUpdate = true;
            ml.position.set(lx, ly, lz); renderer.render(ms, mc);
            const buf = new Uint8Array(16 * 16 * 4); gl.readPixels(0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, buf);
            const px = (i: number) => (buf[i]! + buf[i + 1]! + buf[i + 2]!) / 3;
            return [px((8 * 16 + 4) * 4), px((8 * 16 + 11) * 4)];
          };
          out[0]!.m = [...sample(false, 0, 1, 1), ...sample(true, 0, 1, 1), ...sample(false, 1, 0, 0.2)];
          return out;
        } finally { renderer.dispose(); renderer.forceContextLoss(); }
      }
      `,
      { layers: [testLayers[testLayer('cobble_road')]!, testLayers[testLayer('bridge_timber')]!] },
    );
    assert.deepEqual(pixels[0]!.k, [128, 200, 255, 0, 90, 175, 240, 1]);
    const [dPeak, mPeak, mSwap, dSwap, dOff, mOff] = pixels[0]!.m!;
    assert.ok(
      mPeak! > dPeak! + 20 && mSwap! > dSwap! + 20 && mPeak! - mOff! > dPeak! - dOff! + 20,
      `metal highlight mismatch: ${pixels[0]!.m}`,
    );
    for (const row of pixels) {
      assert.equal(row.glErr, 0, `${row.tier} WebGL2 error`);
      assert.ok(row.luma > 5 && row.luma <= 255);
    }
    console.log('sdksurface: real WebGL2 surface kernels & 4-tier render verified');
  })(),
);

// 3. Procedural surface_texture kernels: turf, overhang, bevel_frame, bricks/planks normalization.
const loadRecipes = (relPath: string): Map<string, RecordEntry<'surface_texture'>['value']> => {
  const mod = readRecordModule(relPath, fs.readFileSync(relPath, 'utf8'));
  const map = new Map<string, RecordEntry<'surface_texture'>['value']>();
  for (const [id, design] of mod.typedDesigns) {
    if (design.schema === 'surface_texture') map.set(id, design.value);
  }
  return map;
};

const worldRecipes = loadRecipes('packages/library/std/world/surface/textures.ashfox');
const structRecipes = loadRecipes('packages/library/std/structure/surface/textures.ashfox');
const blockRecipes = loadRecipes('packages/library/std/structure/surface/blocks.ashfox');

// Deterministic seeds & settings overrides.
{
  const grass = worldRecipes.get('grass_top_texture')!;
  const a = surfaceSampler(grass)(0.31, 0.57);
  const b = surfaceSampler(grass)(0.31, 0.57);
  assert.deepEqual(a, b);
  const diffSeed = surfaceSampler({ ...grass, seed: grass.seed + 7 })(0.31, 0.57);
  assert.notEqual(diffSeed.height, a.height);

  const highNoise = surfaceSampler(grass, {
    ...DEFAULT_ASHFOX_SETTINGS.blocks,
    noiseStrength: DEFAULT_ASHFOX_SETTINGS.blocks.noiseStrength * 2.5,
  })(0.31, 0.57);
  const highContrast = surfaceSampler(grass, {
    ...DEFAULT_ASHFOX_SETTINGS.blocks,
    groundContrastMax: DEFAULT_ASHFOX_SETTINGS.blocks.groundContrastMax * 1.5,
  })(0.31, 0.57);
  const quantized = surfaceSampler(grass, {
    ...DEFAULT_ASHFOX_SETTINGS.blocks,
    maxColors: 3,
  });
  const distinctR = new Set<number>();
  for (let i = 0; i < 16; i += 1) {
    distinctR.add(Math.round(quantized((i + 0.5) / 16, 0.37).rgb[0] * 1000));
  }
  assert.ok(highNoise.height !== a.height || highContrast.height !== a.height);
  assert.ok(distinctR.size <= 3, `expected <= 3 quantized colours, got ${distinctR.size}`);
}

// Malformed schema and sampler parameter rejection.
{
  const parseTex = (body: string) =>
    readRecordModule(
      'bad.ashfox',
      `ashfox 1 module bad { export design t : surface_texture { ${body} } }`,
    );
  const baseHeader =
    'size = 64px; seed = 1; ramp = [#222222, #888888]; roughness = { base = 0.8; from_height = -0.1; };';
  assert.throws(() => parseTex(`${baseHeader} layers = [{ kernel = unknown_op; }];`));
  assert.throws(() => parseTex(`${baseHeader} layers = [{ kernel = bricks; rows = 0; }];`));
  assert.throws(() =>
    parseTex(`${baseHeader} layers = [{ kernel = bevel_frame; border = 0.5; }];`),
  );
  assert.throws(() => parseTex(`${baseHeader} layers = [{ kernel = overhang; lip = 0.9; }];`));
  assert.throws(() =>
    parseTex(
      `${baseHeader} layers = [{ kernel = overhang; layers = [{ kernel = fbm; scale = 4; }]; }];`,
    ),
  );
  const overhangBase = worldRecipes.get('grass_side_texture')!;
  const ovLayer = overhangBase.layers[0]!;
  assert.throws(() =>
    surfaceSampler({ ...overhangBase, layers: [{ ...ovLayer, lip: 0.15, amplitude: 0.15 }] }),
  );
  assert.throws(() =>
    surfaceSampler({ ...overhangBase, layers: [{ ...ovLayer, under_ramp: ['#5b3a22'] }] }),
  );
  assert.throws(() =>
    surfaceSampler({ ...overhangBase, layers: [{ ...ovLayer, under_roughness: undefined }] }),
  );
  assert.throws(() => surfaceSampler({ ...overhangBase, layers: [ovLayer, ovLayer] }));
  assert.throws(() =>
    surfaceSampler({ ...overhangBase, layers: [{ ...ovLayer, amount: 0 }, ovLayer] }),
  );
  assert.throws(() =>
    surfaceSampler({
      ...overhangBase,
      layers: [{ ...ovLayer, amount: 0, under_roughness: undefined }],
    }),
  );
}

// Zero-weight overhang must be inert before composition and seed assignment.
{
  const grass = worldRecipes.get('grass_top_texture')!;
  const ovLayer = worldRecipes.get('grass_side_texture')!.layers[0]!;
  const zeroOverhang = { ...ovLayer, amount: 0 };
  const baseSamp = surfaceSampler(grass);
  const beforeSamp = surfaceSampler({ ...grass, layers: [zeroOverhang, ...grass.layers] });
  const afterSamp = surfaceSampler({ ...grass, layers: [...grass.layers, zeroOverhang] });
  const activeSamp = surfaceSampler({
    ...grass,
    layers: [...grass.layers, { ...ovLayer, amount: 0.5 }],
  });
  for (const [u, v] of [
    [0.25, 0.05],
    [0.5, 0.05],
    [0.5, 0.24],
    [0.25, 0.5],
    [0.5, 0.8],
  ] as const) {
    const base = baseSamp(u, v, grass.size);
    assert.deepEqual(beforeSamp(u, v, grass.size), base, `zero overhang before at (${u}, ${v})`);
    assert.deepEqual(afterSamp(u, v, grass.size), base, `zero overhang after at (${u}, ${v})`);
  }
  const baseBelow = baseSamp(0.5, 0.8, grass.size);
  const activeBelow = activeSamp(0.5, 0.8, grass.size);
  assert.notEqual(activeBelow.height, baseBelow.height, 'positive overhang changes height');
  assert.notDeepEqual(activeBelow.rgb, baseBelow.rgb, 'positive overhang changes rgb');
  assert.notEqual(
    activeBelow.roughness,
    baseBelow.roughness,
    'positive overhang changes roughness',
  );
}

// Public baker rejects invalid per-layer and zero-total weights while preserving valid controls.
{
  const ovLayer = worldRecipes.get('grass_side_texture')!.layers[0]!;
  const zeroOverhang = { ...ovLayer, amount: 0 };
  const fbmLayer = {
    ...ovLayer,
    kernel: 'fbm' as const,
    scale: 6,
    width: 1,
    octaves: 3,
    phase: 0,
    amount: 0,
    under_ramp: undefined,
    under_roughness: undefined,
    under_seed: undefined,
  };
  const recipe = {
    size: 64 as const,
    seed: 7,
    ramp: ['#1d1f24', '#3c4049'],
    roughness: { base: 0.85, from_height: -0.1 },
    contrast: 1,
    relief: 0.02,
    metallic: 0,
    layers: [],
  };
  const bake = (layers: RecordEntry<'surface_texture'>['value']['layers']) =>
    bakeSurfaceTexture({ ...recipe, layers }, 64);
  const halfFbm = { ...fbmLayer, amount: 0.5 };
  for (const [label, layers] of [
    ['overhang NaN', [{ ...ovLayer, amount: Number.NaN }]],
    ['overhang +Infinity', [{ ...ovLayer, amount: Number.POSITIVE_INFINITY }]],
    ['overhang -Infinity', [{ ...ovLayer, amount: Number.NEGATIVE_INFINITY }]],
    ['overhang -0.25 + fbm 0.5', [{ ...ovLayer, amount: -0.25 }, halfFbm]],
    ['overhang 1.25', [{ ...ovLayer, amount: 1.25 }]],
    ['fbm -0.25 + 0.5', [{ ...fbmLayer, amount: -0.25 }, halfFbm]],
    ['fbm 1.25 + 0.5', [{ ...fbmLayer, amount: 1.25 }, halfFbm]],
  ] as const) {
    assert.throws(
      () => bake([...layers]),
      (err) => err instanceof RangeError && /finite amount in \[0, 1\]/.test(err.message),
      label,
    );
  }
  for (const layers of [[fbmLayer], [zeroOverhang]]) {
    assert.throws(
      () => bake(layers),
      (err) => err instanceof RangeError && /positive total layer weight/.test(err.message),
    );
  }
  const positive = bake([halfFbm]);
  assert.deepEqual(bake([halfFbm, zeroOverhang]), positive);
  assert.deepEqual(bake([halfFbm, fbmLayer]), positive);
  for (const k of ['cracks', 'turf'] as const) {
    const zero = { ...fbmLayer, kernel: k, amount: 0 };
    assert.deepEqual(bake([zero, halfFbm]), positive, `${k} zero before`);
    assert.deepEqual(bake([halfFbm, zero]), positive, `${k} zero after`);
    assert.notDeepEqual(bake([halfFbm, { ...zero, amount: 0.5 }]), positive, `${k} active`);
  }
  const fullFbm = bake([{ ...fbmLayer, amount: 1 }]);
  assert.deepEqual(bake([{ ...fbmLayer, amount: 1 }, zeroOverhang]), fullFbm);
  const fullOverhang = bake([{ ...ovLayer, amount: 1 }]);
  assert.equal(fullOverhang.size, 64);
  assert.deepEqual(bake([{ ...ovLayer, amount: 1 }, fbmLayer]), fullOverhang);
  // #3167: joint_depth, independent roughness (base, from_height), midpoint contrast, secondary layer.
  for (const k of ['plank_grain', 'masonry_bevel'] as const) {
    const rOf = (o: Partial<typeof recipe>, l: Record<string, unknown> = {}) => ({
      ...recipe,
      ...o,
      layers: [{ ...fbmLayer, kernel: k, scale: 4, amount: 1, ...l }],
    });
    const d15 = surfaceSampler(rOf({}, { joint_depth: 0.15 }));
    const d85 = surfaceSampler(rOf({}, { joint_depth: 0.85 }));
    const bLo = surfaceSampler(rOf({ roughness: { base: 0.2, from_height: 0 } }));
    const bHi = surfaceSampler(rOf({ roughness: { base: 0.85, from_height: 0 } }));
    const fNeg = surfaceSampler(rOf({ roughness: { base: 0.5, from_height: -0.3 } }));
    const fPos = surfaceSampler(rOf({ roughness: { base: 0.5, from_height: 0.3 } }));
    const c1 = surfaceSampler(rOf({ contrast: 1 }));
    const c05 = surfaceSampler(rOf({ contrast: 0.5 }));
    let [gU, gV, gH, fU, fV, fH] = [0, 0, 1, 0, 0, 0];
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 64; x += 1) {
        const [u, v] = [(x + 0.5) / 64, (y + 0.5) / 64];
        const h1 = c1(u, v).height;
        assert.ok(Math.abs(c05(u, v).height - 0.5 - 0.5 * (h1 - 0.5)) < 1e-6, `${k} contrast`);
        const h85 = d85(u, v).height;
        if (h85 < gH) [gU, gV, gH] = [u, v, h85];
        if (h85 > fH) [fU, fV, fH] = [u, v, h85];
      }
    }
    assert.ok(d85(gU, gV).height < d15(gU, gV).height - 0.15, `${k} joint_depth`);
    assert.ok(bHi(gU, gV).roughness > bLo(gU, gV).roughness + 0.3, `${k} base groove`);
    assert.ok(bHi(fU, fV).roughness > bLo(fU, fV).roughness + 0.3, `${k} base face`);
    const gD = fPos(gU, gV).roughness - fNeg(gU, gV).roughness;
    const fD = fPos(fU, fV).roughness - fNeg(fU, fV).roughness;
    assert.ok(gD > 0 && fD > gD + 0.1, `${k} from_height ${gD} vs ${fD}`);
  }
  const timber = worldRecipes.get('bridge_timber_texture')!;
  const timberWith = bakeSurfaceTexture(timber, 64);
  const timberOnly = bakeSurfaceTexture({ ...timber, layers: [timber.layers[0]!] }, 64);
  assert.notDeepEqual(timberWith.height, timberOnly.height, 'secondary fbm height');
  assert.notDeepEqual(timberWith.rgba, timberOnly.rgba, 'secondary fbm rgba');
  // #3185: mineral branch preserves weighted secondary fbm/blotch residuals.
  for (const k of ['fbm', 'blotch'] as const) {
    const sec = { ...fbmLayer, kernel: k, scale: 17, amount: 0.4 };
    const zero = { ...sec, amount: 0 };
    const two = [halfFbm, sec];
    const baked = bake(two);
    const dRgba = baked.rgba.reduce((m, v, i) => Math.max(m, Math.abs(v - positive.rgba[i]!)), 0);
    const dH = baked.height.reduce((m, v, i) => Math.max(m, Math.abs(v - positive.height[i]!)), 0);
    assert.ok(dRgba > 0 && dH > 0, `${k} delta rgba=${dRgba} h=${dH}`);
    assert.deepEqual(bake(two), baked, `${k} deterministic`);
    assert.deepEqual(bake([zero, halfFbm]), positive, `${k} zero before`);
    assert.deepEqual(bake([halfFbm, zero]), positive, `${k} zero after`);
    assert.deepEqual(
      bake([
        { ...halfFbm, amount: 0.25 },
        { ...sec, amount: 0.2 },
      ]),
      baked,
      `${k} weight normalization`,
    );
    const samp = surfaceSampler({ ...recipe, layers: two });
    for (let i = 0; i < 64; i += 8) {
      const t = (i + 0.5) / 64;
      assert.ok(Math.abs(samp(0, t).height - samp(1, t).height) < 1e-6, `${k} u seam`);
      assert.ok(Math.abs(samp(t, 0).height - samp(t, 1).height) < 1e-6, `${k} v seam`);
    }
  }
  const tieA = [halfFbm, { ...fbmLayer, scale: 17, amount: 0.5 }];
  const tieB = [{ ...fbmLayer, scale: 17, amount: 0.5 }, halfFbm];
  assert.deepEqual(bake(tieA), bake(tieA), 'mineral tie deterministic');
  assert.notDeepEqual(bake(tieA), bake(tieB), 'mineral tie selects first primary');
}

// grass_side_texture at 128 px and 64 px: zero dirt above lip, wavy lower edge, dirt continuity, horizontal seam.
for (const size of [64, 128] as const) {
  const side = worldRecipes.get('grass_side_texture')!;
  const dirt = worldRecipes.get('dirt_texture')!;
  const sideSamp = surfaceSampler(side);
  const dirtSamp = surfaceSampler(dirt);
  const lipRows: number[] = [];
  for (let x = 0; x < size; x += 1) {
    const u = (x + 0.5) / size;
    const top = sideSamp(u, 0.5 / size, size);
    assert.ok(top.rgb[1] > top.rgb[0] * 1.15, `size=${size} x=${x} top row must be pure turf`);
    let lastGreen = 0;
    for (let y = 0; y < size; y += 1) {
      const px = sideSamp(u, (y + 0.5) / size, size);
      if (px.rgb[1] > px.rgb[0] * 1.05) lastGreen = y;
      else if (y < size * 0.12) assert.fail(`size=${size} dirt leaked into top at (${x}, ${y})`);
    }
    lipRows.push(lastGreen);
    const botSide = sideSamp(u, 0.85, size);
    const botDirt = dirtSamp(u, 0.85, size);
    assert.ok(Math.abs(botSide.rgb[0] - botDirt.rgb[0]) < 1e-4, 'dirt red continuity');
    assert.ok(Math.abs(botSide.rgb[1] - botDirt.rgb[1]) < 1e-4, 'dirt green continuity');
    assert.ok(Math.abs(botSide.rgb[2] - botDirt.rgb[2]) < 1e-4, 'dirt blue continuity');
    assert.ok(Math.abs(botSide.roughness - botDirt.roughness) < 1e-4, 'dirt roughness continuity');
  }
  const minLip = Math.min(...lipRows);
  const maxLip = Math.max(...lipRows);
  assert.ok(
    maxLip - minLip >= (size === 128 ? 10 : 5),
    `expected wavy lip, got ${minLip}..${maxLip}`,
  );
  // Horizontal seam continuity (u=0 vs u=1).
  for (let y = 0; y < size; y += 4) {
    const v = (y + 0.5) / size;
    const left = sideSamp(0, v, size);
    const right = sideSamp(1, v, size);
    assert.ok(Math.abs(left.height - right.height) < 1e-6, 'overhang horizontal seam');
    assert.ok(Math.abs(left.rgb[1] - right.rgb[1]) < 1e-6, 'overhang horizontal rgb seam');
  }
}

// turf at 128 px and 64 px: two distinct blade directions and periodic seams.
for (const size of [64, 128] as const) {
  const grass = worldRecipes.get('grass_top_texture')!;
  const samp = surfaceSampler(grass);
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const v = samp((x + 0.5) / size, (y + 0.5) / size, size).height;
      h[y * size + x] = v;
      assert.ok(v > 0 && v < 1, `turf clipping at size=${size}`);
    }
  }
  // Check normal gradient energy in both diagonal quadrants (two crossed blade directions).
  const nOut = new Float32Array(size * size * 3);
  let posQuad = 0;
  let negQuad = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const at = (xx: number, yy: number) => h[((yy + size) % size) * size + ((xx + size) % size)]!;
      const idx = y * size + x;
      writeSobelNormal(
        nOut,
        idx,
        at(x - 1, y - 1),
        at(x, y - 1),
        at(x + 1, y - 1),
        at(x - 1, y),
        at(x + 1, y),
        at(x - 1, y + 1),
        at(x, y + 1),
        at(x + 1, y + 1),
        grass.relief * size,
      );
      const nx = nOut[idx * 3]!;
      const ny = nOut[idx * 3 + 1]!;
      if (Math.hypot(nx, ny) < 0.08) continue;
      if (nx * ny > 0) posQuad += 1;
      else negQuad += 1;
    }
  }
  assert.ok(
    posQuad > size && negQuad > size,
    `expected two blade directions: ${posQuad}/${negQuad}`,
  );
  // Exact toroidal seams on turf.
  for (let i = 0; i < size; i += 4) {
    const t = (i + 0.5) / size;
    assert.ok(Math.abs(samp(0, t, size).height - samp(1, t, size).height) < 1e-6);
    assert.ok(Math.abs(samp(t, 0, size).height - samp(t, 1, size).height) < 1e-6);
  }
}

// #3402: bounded grass ridges, matte turf, satin prop_metal & clean buoy styles.
{
  const gTile = bakePbrSurfaceTile(worldRecipes.get('grass_top_texture')!, 128);
  const gThr =
    Math.min(...gTile.height) + (Math.max(...gTile.height) - Math.min(...gTile.height)) * 0.6;
  const gVis = new Uint8Array(16384);
  let gMaxSpan = 0;
  for (let s = 0; s < 16384; s += 1) {
    if (gVis[s] || gTile.height[s]! < gThr) continue;
    const q = [s];
    gVis[s] = 1;
    let [x0, x1, y0, y1] = [s & 127, s & 127, s >> 7, s >> 7];
    for (let k = 0; k < q.length; k += 1) {
      const [cx, cy] = [q[k]! & 127, q[k]! >> 7];
      [x0, x1, y0, y1] = [Math.min(x0, cx), Math.max(x1, cx), Math.min(y0, cy), Math.max(y1, cy)];
      for (let dy = -1; dy <= 1; dy += 1)
        for (let dx = -1; dx <= 1; dx += 1) {
          const [nx, ny] = [cx + dx, cy + dy];
          const ni = (ny << 7) | nx;
          if (nx >= 0 && nx < 128 && ny >= 0 && ny < 128 && !gVis[ni] && gTile.height[ni]! >= gThr)
            ((gVis[ni] = 1), q.push(ni));
        }
    }
    gMaxSpan = Math.max(gMaxSpan, Math.hypot(x1 - x0, y1 - y0));
  }
  assert.ok(gMaxSpan < 18 && Math.min(...gTile.roughness) >= 0.7, `grass span=${gMaxSpan}`);
  const mTile = bakePbrSurfaceTile(worldRecipes.get('prop_metal_texture')!, 512);
  const mNrm = tileSurfaceNormals('m', new Map([['m', mTile]]));
  let [mSlope, mRMin] = [0, 1];
  for (let i = 0; i < 262144; i += 1) {
    mSlope = Math.max(
      mSlope,
      Math.hypot(mNrm[i * 3]!, mNrm[i * 3 + 1]!) / Math.max(1e-4, mNrm[i * 3 + 2]!),
    );
    mRMin = Math.min(mRMin, mTile.roughness[i]!);
  }
  assert.ok(
    mTile.metallic >= 0.85 && mSlope < 0.12 && mRMin >= 0.35,
    `metal slope=${mSlope} r=${mRMin}`,
  );
  const metalSrc = fs.readFileSync('packages/library/std/core/material/metal.ashfox', 'utf8');
  assert.ok(!/buoy_(dark|patina)[^}]*(paint = (patina|brass)|grain = clustered)/u.test(metalSrc));
}

// bevel_frame (chiseled stone): raised chamfered border, recessed inner panel, grooves.
for (const size of [64, 128] as const) {
  const chiseled = structRecipes.get('arch_chiseled_stone_texture')!;
  const samp = surfaceSampler(chiseled);
  const borderSample = samp(0.07, 0.5, size).height;
  const centerSample = samp(0.5, 0.5, size).height;
  const grooveSample = samp(0.14, 0.5, size).height;
  assert.ok(borderSample > centerSample + 0.25, `raised border > recessed center at ${size}`);
  assert.ok(grooveSample < borderSample - 0.3, `carved groove at border junction at ${size}`);
}

// bricks per-axis mortar width equality within 1 texel (default and custom rows) + odd-row stagger continuity.
for (const rows of [8, 12, 5]) {
  const scale = 4;
  const widthPx = 2;
  const size = 128;
  const recipe: RecordEntry<'surface_texture'>['value'] = {
    source: 'procedural',
    maps: undefined,
    size,
    seed: 19,
    ramp: ['#333333', '#aaaaaa'],
    layers: [
      {
        kernel: 'bricks',
        scale,
        rows,
        stagger: 0.5,
        octaves: 1,
        amount: 1,
        width: widthPx,
        phase: 0,
        pattern: 'vertical',
        joint_depth: 0.4,
        lip: 0.22,
        amplitude: 0.08,
        under_ramp: undefined,
        under_roughness: undefined,
        under_seed: undefined,
        under_contrast: 1.35,
        border: 0.14,
        recess: 0.42,
        bevel: undefined,
        fracture_density: undefined,
        nails: undefined,
      },
    ],
    roughness: { base: 0.85, from_height: -0.1 },
    contrast: 1,
    relief: 0.03,
    metallic: 0,
  };
  const samp = surfaceSampler(recipe);
  const thresh = 0.32;
  // Measure vertical mortar width across X inside row 1 (y = 0.5 / rows -> clear of horizontal seams).
  const yRow = 1 / rows;
  let xMortar = 0;
  for (let x = 0; x < size; x += 1) {
    if (samp((x + 0.5) / size, yRow, size).height < thresh) xMortar += 1;
  }
  const avgMortarX = xMortar / scale;
  // Measure horizontal mortar width across Y at x = 0.1 (clear of vertical seams).
  let yMortar = 0;
  for (let y = 0; y < size; y += 1) {
    if (samp(0.1, (y + 0.5) / size, size).height < thresh) yMortar += 1;
  }
  const avgMortarY = yMortar / rows;
  assert.ok(
    Math.abs(avgMortarX - avgMortarY) <= 1.0,
    `rows=${rows} mortar mismatch X=${avgMortarX.toFixed(2)} Y=${avgMortarY.toFixed(2)}`,
  );
  // Stagger seam continuity across u=0/1 and v=0/1 (even for odd rows!).
  for (let i = 0; i < size; i += 8) {
    const t = (i + 0.5) / size;
    assert.ok(Math.abs(samp(0, t, size).height - samp(1, t, size).height) < 1e-6);
    assert.ok(Math.abs(samp(t, 0, size).height - samp(t, 1, size).height) < 1e-6);
  }
}

// Oak planks readable seams and zero clipping on block_bricks / block_oak_planks.
{
  const oak = blockRecipes.get('block_oak_planks')!;
  const bricks = blockRecipes.get('block_bricks')!;
  for (const r of [oak, bricks]) {
    const samp = surfaceSampler(r);
    let lo = 1;
    let hi = 0;
    for (let y = 0; y < 128; y += 1) {
      for (let x = 0; x < 128; x += 1) {
        const h = samp((x + 0.5) / 128, (y + 0.5) / 128, 128).height;
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
    }
    assert.ok(lo > 0 && hi < 1, `unexpected clipping lo=${lo} hi=${hi}`);
    assert.ok(hi - lo > 0.35, `expected strong seam relief, got ${hi - lo}`);
  }
}

// #3033: surface descriptors, packed flags, 256px relief/basin bake, flat basin=0.
{
  const s = (b: string) =>
    readRecordModule(
      's.ashfox',
      `ashfox 1 module s { export design d : surface { texture = t.tex; flags = { wet = true; snow = true; }; ${b} } }`,
    );
  for (const bad of [
    'relief_depth=0.06m;',
    'relief_depth=0m;',
    'porosity=1.2;',
    'puddle_affinity=-0.1;',
  ])
    assert.throws(() => s(bad));
  const dv = s(
    'relief_depth=0.03m; porosity=0.4; puddle_affinity=0.8; height=0.5;',
  ).typedDesigns.get('d')!;
  assert.ok(
    dv.schema === 'surface' &&
      dv.value.relief_depth === 0.03 &&
      dv.value.height === 0.5 &&
      dv.value.porosity === 0.4 &&
      dv.value.puddle_affinity === 0.8,
  );
  const [p] = packTerrainSurfaceLayerUniforms(
    [{ ...testLayers[0]!, porosity: 0.4, puddleAffinity: 0.8 }],
    true,
  );
  assert.deepEqual([(p!.x & 64) !== 0, (p!.x >> 7) & 255, (p!.x >> 15) & 255], [true, 102, 204]);
  for (const id of ['cobble_road_texture', 'bridge_timber_texture'] as const) {
    const r = worldRecipes.get(id)!;
    const b = bakeSurfaceTexture(r, 256);
    assert.ok(r.size === 256 && b.basinPotential.some((v) => v > 0.2), `${id} basins`);
    assert.deepEqual(b.basinPotential, bakeSurfaceTexture(r, 256).basinPotential);
    const samp = surfaceSampler(r, DEFAULT_ASHFOX_SETTINGS.blocks, 256);
    for (let i = 0; i < 256; i += 16) {
      const t = (i + 0.5) / 256;
      assert.ok(
        Math.abs(samp(0, t).height - samp(1, t).height) < 1e-6 &&
          Math.abs(samp(t, 0).height - samp(t, 1).height) < 1e-6,
        `${id} periodic seam`,
      );
    }
  }
  const base = worldRecipes.get('cobble_road_texture')!;
  const flat = {
    ...base,
    contrast: 0.1,
    layers: [{ ...base.layers[0]!, kernel: 'stripes' as const, width: 0, joint_depth: 0 }],
  };
  assert.ok(bakeSurfaceTexture(flat, 64).basinPotential.every((v) => v === 0));
}

// #3082: native near/mid/far POM terrain variants bound & selected from live draws.
{
  const gdFiles = generateRuntimeSdk('godot', ['m']);
  const gdRt = gdFiles.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  const gdDs = gdFiles.find((f) => f.fileName === 'ashfox_depthSurface_depth_surface.gd')!.content;
  assert.ok(
    !gdFiles.some((f) => /ashfox_terrain_arr_(mid|far)\.gdshader$/u.test(f.fileName)),
    'no raw un-substituted Godot terrain variant files',
  );
  const extractGd = (name: string): string => {
    const m = gdRt.match(new RegExp(`^const ${name} := ("(?:\\\\.|[^"\\\\])*")$`, 'mu'));
    assert.ok(m, `missing ${name}`);
    return JSON.parse(m[1]!) as string;
  };
  const [gdNear, gdMid, gdFar] = [
    extractGd('ASHFOX_TERRAIN_ARRAY_SHADER'),
    extractGd('ASHFOX_TERRAIN_ARRAY_MID_SHADER'),
    extractGd('ASHFOX_TERRAIN_ARRAY_FAR_SHADER'),
  ];
  for (const s of [gdNear, gdMid, gdFar]) {
    assert.ok(
      !/\/\/ @ashfox:(?!generated-)/u.test(s) && s.includes('ASHFOX_HAS_DIRECT_CREVICE'),
      'derived Godot variant fully composed',
    );
  }
  assert.ok(gdNear.includes('DEPTH = out_frag_depth;') && gdNear.includes('ashfoxTerrainPomUv('));
  assert.ok(!gdMid.includes('DEPTH =') && gdMid.includes('ashfoxTerrainPomUv('));
  assert.ok(
    !gdFar.includes('DEPTH =') && !/if \(pom_steps > 0 && dist < pom_fade_end\)/u.test(gdFar),
  );
  assert.ok(
    [
      '_ensure_terrain_variants()',
      '_track_terrain_surface(',
      '_update_terrain_variants(cam_pos, active_cam)',
      'AshfoxDepthSurface.select_terrain_variant(',
      'pom_enabled',
      '_terrain_mid_material = null',
      '_terrain_far_material = null',
      '_terrain_arr_mats, _terrain_surfaces]',
    ].every((t) => gdRt.includes(t)) &&
      !gdRt.includes('_terrain_surfaces.clear()') &&
      !gdRt.includes('select_terrain_material') &&
      !gdDs.includes('select_terrain_material') &&
      !gdDs.includes('material_override') &&
      [
        '0.5',
        '5.0',
        '10.0',
        'return 12',
        'return 20',
        'return 32',
        'set_surface_override_material(',
      ].every((t) => gdDs.includes(t)),
  );
  const csFiles = generateRuntimeSdk('unity', ['m']);
  const csRt = csFiles.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const csDs = csFiles.find((f) => f.fileName === 'Ashfox_depthSurface_DepthSurface.cs')!.content;
  const csSh = csFiles.find((f) => f.fileName === 'AshfoxWorldTerrainArray.shader')!.content;
  assert.ok(
    csSh.includes('#pragma multi_compile_fragment _ ASHFOX_POM_MID ASHFOX_POM_DEPTH_WRITE'),
  );
  assert.ok(
    [
      '_pom_near',
      '_pom_mid',
      '_pom_far',
      'UpdateTerrainVariants(camera);',
      'RecomputeTerrainReliefDepths();',
      'if (_lastTerrainCam != null) UpdateTerrainVariants(_lastTerrainCam);',
      'Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.SelectTerrainVariant(',
      '_terrainSurfaces.Clear();',
      '_terrainVariantSets.Clear();',
      '_uv2Scratch.Clear();',
      '_terrainDepthsBuf = null;',
      '_lastTerrainCam = null;',
    ].every((t) => csRt.includes(t)) &&
      !csRt.includes('Destroy(_lastTerrainCam)') &&
      !csRt.includes('SelectTerrainMaterial') &&
      !csDs.includes('SelectTerrainMaterial') &&
      [
        '0.5f',
        '5.0f',
        '10.0f',
        'return 12',
        'return 20',
        'return 32',
        'renderer.sharedMaterials = slotBuffer;',
        'UnityEngine.Renderer',
      ].every((t) => csDs.includes(t)),
  );
  const gdGi = gdFiles.find((f) => f.fileName === 'ashfox_voxelGi_voxel_gi.gd')!.content;
  const csGi = csFiles.find((f) => f.fileName === 'Ashfox_voxelGi_VoxelGi.cs')!.content;
  assert.ok(gdRt.includes('_dispose_voxel_gi()\n\t\t_release_world_materials()'));
  assert.ok(csRt.includes('DisposeVoxelGi();\n            DisposeAmbience();'));
  assert.ok(gdGi.includes('decode_payload_checked(') && csGi.includes('DecodePayload('));
  assert.ok(gdRt.includes('uAshfoxGiPacked') && csRt.includes('_AshfoxGiPacked'));
}

// #3245: default natural albedo & vivid custom recipe survival at 256/512 px with non-color invariance.
{
  const leafMod = readRecordModule(
    'packages/library/std/world/leaf/canopy.ashfox',
    fs.readFileSync('packages/library/std/world/leaf/canopy.ashfox', 'utf8'),
  );
  const sakura = leafMod.typedDesigns.get('crown_sakura')!;
  assert.equal(sakura.schema, 'leaf_cluster');
  // Scalar locals + Float64Array avoid V8 13.6 CreateObjectLiteral double-box sharing across calls (#3328).
  const chromaSat = (rgba: Uint8Array, maskAlpha = false): Float64Array => {
    let n = 0;
    let satSum = 0;
    let ySum = 0;
    let ySq = 0;
    let clipHi = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (maskAlpha && rgba[i + 3] === 0) continue;
      const sr = rgba[i]!;
      const sg = rgba[i + 1]!;
      const sb = rgba[i + 2]!;
      const r = srgbChannelToLinear(sr / 255);
      const g = srgbChannelToLinear(sg / 255);
      const b = srgbChannelToLinear(sb / 255);
      const hi = Math.max(r, g, b);
      const lo = Math.min(r, g, b);
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      satSum += hi > 1e-5 ? (hi - lo) / hi : 0;
      ySum += y;
      ySq += y * y;
      if (sr >= 250 || sg >= 250 || sb >= 250) clipHi += 1;
      n += 1;
    }
    const yMean = ySum / n;
    return new Float64Array([
      satSum / n,
      yMean,
      Math.sqrt(Math.max(0, ySq / n - yMean * yMean)),
      clipHi,
    ]);
  };
  const fmtChroma = (m: Float64Array) =>
    `{"satMean":${m[0]},"yMean":${m[1]},"yStd":${m[2]},"clipHi":${m[3]}}`;
  const sameArr = (a: Float32Array, b: Float32Array, label: string) => {
    assert.equal(a.length, b.length, label);
    for (let i = 0; i < a.length; i += 1) assert.equal(a[i], b[i], `${label}@${i}`);
  };
  for (const id of [
    'arch_brick_urban_texture',
    'arch_oak_planks_texture',
    'arch_stone_brick_texture',
    'arch_cobblestone_texture',
  ] as const) {
    const baseRec = structRecipes.get(id)!;
    const vividRec = {
      ...baseRec,
      ramp:
        id === 'arch_brick_urban_texture'
          ? ['#6e1018', '#b01e2a', '#e03a44', '#ff6c72']
          : ['#10308a', '#2458cc', '#3b7cf0', '#6ca4ff'],
    };
    for (const px of [256, 512] as const) {
      const def = bakePbrSurfaceTile(baseRec, px);
      const viv = bakePbrSurfaceTile(vividRec, px);
      const ds = chromaSat(def.rgba);
      assert.ok(ds[3] === 0 && ds[2]! > 0.02, `${id}@${px} default clip=${ds[3]} std=${ds[2]}`);
      assert.ok(chromaSat(viv.rgba)[0]! > 0.65, `${id}@${px} vivid palette lost chroma`);
      sameArr(viv.height, def.height, `${id}@${px} height`);
      sameArr(viv.roughness, def.roughness, `${id}@${px} roughness`);
      assert.equal(viv.metallic, def.metallic, `${id}@${px} metallic unchanged`);
    }
  }
  const grassRec = worldRecipes.get('grass_top_texture')!;
  const gs = chromaSat(bakePbrSurfaceTile(grassRec, 256).rgba);
  assert.ok(
    gs[3] === 0 && gs[0]! < 0.7 && gs[2]! > 0.005 && gs[2]! < 0.04,
    `grass=${fmtChroma(gs)}`,
  );
  const { dryRoughnessMin: rMin, dryRoughnessMax: rMax } = ART_DIRECTION_BOUNDS;
  for (const px of [256, 512] as const) {
    const b = bakePbrSurfaceTile(grassRec, px);
    const n = tileSurfaceNormals('grass_top_texture', new Map([['grass_top_texture', b]]));
    let [tilt, rLo, rHi] = [0, 1, 0];
    for (let i = 0; i < px * px; i += 1) {
      tilt += Math.hypot(n[i * 3]!, n[i * 3 + 1]!);
      [rLo, rHi] = [Math.min(rLo, b.roughness[i]!), Math.max(rHi, b.roughness[i]!)];
    }
    const ok = (t: number) =>
      t > 0.08 && rLo >= rMin - 1e-4 && rHi <= rMax + 1e-4 && rHi - rLo >= 0.04;
    assert.ok(ok(tilt / (px * px)) && !ok(0), `grass@${px}`);
  }
  const vividSakura = {
    ...sakura.value,
    ramp: ['#b8006a', '#e81a8c', '#ff54b8', '#ff96d4'],
    accent_ramp: ['#ff2299', '#ff66c4', '#b8006a'],
  };
  for (const px of [128, 256] as const) {
    const defL = bakePbrSurfaceTile(sakura.value, px);
    const vivL = bakePbrSurfaceTile(vividSakura, px);
    const ds = chromaSat(defL.rgba, true);
    const defSnap = Float64Array.from(ds);
    const vs = chromaSat(vivL.rgba, true);
    assert.deepEqual(ds, defSnap, `sakura@${px} default stats mutated by vivid call`);
    const targetL = toLinear(srgbFromHex('#e3beca'));
    assert.ok(
      ds[3] === 0 && ds[0]! < 0.45 && targetL[0] > targetL[1],
      `sakura@${px} ${fmtChroma(ds)}`,
    );
    assert.ok(vs[0]! > ds[0]! + 0.35, `sakura@${px} vivid accent lost chroma`);
    sameArr(vivL.height, defL.height, `sakura@${px} height`);
    sameArr(vivL.roughness, defL.roughness, `sakura@${px} roughness`);
    sameArr(vivL.normals!, defL.normals!, `sakura@${px} normals`);
    for (let i = 3; i < defL.rgba.length; i += 4)
      assert.equal(vivL.rgba[i], defL.rgba[i], `sakura@${px} alpha unchanged`);
  }
}

// #3276: omitted terrainTilePx resolves to 512, draftSpec decouples >64 catalog slots, packed atlases keep 4096 cap, and fallback recipes honor 512px.
{
  assert.equal(resolveSettings(undefined).world.terrainTilePx, 512);
  assert.equal(resolveSettings({ world: { terrainTilePx: 256 } }).world.terrainTilePx, 256);
  const fullGrid = sourceTable(testSurfaceCatalog).draftSpec;
  assert.ok(fullGrid.cols * fullGrid.rows >= testSurfaceCatalog.surfaces.length);
  assert.equal(terrainAtlasSpec(512, 67).height, 4608);
  assert.throws(() => terrainAtlasSpec(512, 73), /4608/);
  const birch = structRecipes.get('arch_birch_log_texture')!;
  const b256 = bakePbrSurfaceTile(birch, 256);
  const b512 = bakePbrSurfaceTile(birch, 512);
  assert.equal(b512.size, 512);
  assert.deepEqual(bakePbrSurfaceTile(birch, 512).height, b512.height);
  assert.equal(b256.size, 256);
  for (const id of [
    'arch_cobblestone_texture',
    'arch_brick_urban_texture',
    'arch_oak_planks_texture',
  ] as const) {
    const rec = structRecipes.get(id)!;
    const s256 = bakePbrSurfaceTile(rec, 256);
    const s512 = bakePbrSurfaceTile(rec, 512);
    let e512 = 0;
    let eUp = 0;
    for (let y = 0; y < 512; y += 2) {
      for (let x = 0; x < 511; x += 1) {
        e512 += Math.abs(s512.height[y * 512 + x + 1]! - s512.height[y * 512 + x]!);
        eUp += Math.abs(
          s256.height[(y >> 1) * 256 + Math.min(255, (x + 1) >> 1)]! -
            s256.height[(y >> 1) * 256 + (x >> 1)]!,
        );
      }
    }
    assert.ok(e512 > eUp * 1.05, `${id} native 512px detail must exceed upscaled 256px`);
  }
}

// #3371: C4 neutral blocks, covariant normals, isotropy, masonry caps & world policy.
{
  const tbl = sourceTable(testSurfaceCatalog);
  const ids = [
    'cobble_road',
    'dirt',
    'beach_sand',
    'arch_plaster_clean',
    'concrete_slab',
    'alpine_rock',
    'riverbed_pebble',
    'arch_chiseled_stone',
    'stone_bricks',
    'bricks',
  ] as const;
  for (const id of ids) {
    const idx = tbl.index(id);
    const layer = tbl.layers[idx]!;
    const capSlot = tbl.traits[idx]!.cap;
    const isCap = id === 'stone_bricks' || id === 'bricks';
    assert.ok(
      layer.variation === 'none' && layer.triplanar && (capSlot !== undefined) === isCap,
      id,
    );
    const rec = isCap ? tbl.records[capSlot!]! : tbl.records[idx]!;
    if (rec.recipe.schema === 'leaf_cluster') continue;
    const s = bakePbrSurfaceTile(rec.recipe.value, 512, undefined, 1, rec.value.material, isCap);
    const nrm = tileSurfaceNormals(rec.id, new Map([[rec.id, s]]));
    assert.equal(
      isCap || classifyMaterialSymmetry(rec.recipe.value.layers, rec.value.material) === 'neutral',
      true,
    );
    let [gx2, gy2] = [0, 0];
    for (let y = 0; y < 512; y += 4)
      for (let x = 0; x < 512; x += 4) {
        const [i, j] = [y * 512 + x, x * 512 + (511 - y)];
        const [ex, ey, ez] = [nrm[i * 3 + 1]!, -nrm[i * 3]!, nrm[i * 3 + 2]!];
        assert.ok(
          Math.abs(s.height[i]! - s.height[j]!) < 1e-5 &&
            Math.abs(s.roughness[i]! - s.roughness[j]!) < 1e-5 &&
            s.rgba[i * 4] === s.rgba[j * 4],
          `${id} C4`,
        );
        assert.ok(
          Math.hypot(nrm[j * 3]! - ex, nrm[j * 3 + 1]! - ey, nrm[j * 3 + 2]! - ez) < 1e-3,
          `${id} normal`,
        );
        gx2 += (s.height[y * 512 + ((x + 1) & 511)]! - s.height[i]!) ** 2;
        gy2 += (s.height[((x + 1) & 511) * 512 + (511 - y)]! - s.height[j]!) ** 2;
      }
    if (gy2 > 0) assert.ok(Math.abs(gx2 / gy2 - 1) < 0.05, `${id} isotropy ${gx2 / gy2}`);
  }
  assert.notEqual(tbl.layers[tbl.index('grass_top')]!.variation, 'none', 'directional grass kept');
  const [gSide, dirt] = [tbl.index('grass_side'), tbl.index('dirt')];
  assert.ok(tbl.traits[gSide]!.flipV && tbl.traits[gSide]!.side === undefined);
  for (const id of ['grass_top', 'grass_top_tropical', 'moss', 'tundra_lichen'] as const) {
    const i = tbl.index(id);
    assert.deepEqual([tbl.traits[i]!.side, tbl.strata[i]![0]], [gSide, dirt], id);
  }
  for (const id of ['prop_moss_rock', 'prop_leaf_broad'] as const)
    assert.equal(tbl.traits[tbl.index(id)]!.side, undefined, id);
}

// #3600: contrast=1, dry roughness bounds, unclipped micro-roughness, profiles & unit normals.
{
  const readStd = (rel: string) => fs.readFileSync(`packages/library/std/${rel}.ashfox`, 'utf8');
  const { dryRoughnessMin: rMin, dryRoughnessMax: rMax } = ART_DIRECTION_BOUNDS;
  for (const rel of ['structure/surface/fixtures', 'structure/orbital/crust'] as const) {
    for (const [id, e] of readRecordModule(rel, readStd(rel)).typedDesigns) {
      if (e.schema !== 'surface_texture') continue;
      assert.equal(e.value.contrast, 1, `${id}.contrast`);
      if (e.value.metallic === 0 && !/(glass|glowstone)/u.test(id))
        assert.ok(
          bakePbrSurfaceTile(e.value, 64).roughness.every(
            (v) => v >= rMin - 1e-4 && v <= rMax + 1e-4,
          ),
          id,
        );
    }
  }
  assert.ok(
    !/roughness\s*:\s*ratio\s*=\s*0\.(62|72)\b/u.test(
      readStd('core/material/wood') + readStd('core/material/stone'),
    ) &&
      !/(skin_finish|wood_finish)\s*\{[^}]*roughness\s*=\s*0\.(64|72)\b/u.test(
        readStd('core/material/finish'),
      ) &&
      !/fill\s*=\s*paint;\s*roughness\s*=\s*0\.72\b/u.test(
        ['bus_shelter', 'modern_bench', 'modern_bollard', 'modern_streetlight', 'traffic_signal']
          .map((n) => readStd(`asset/street/${n}`))
          .join('\n'),
      ),
  );
  for (const [id, edge, cap] of [
    ['cobble_road_texture', rMin, 0.35],
    ['arch_roof_clay_texture', rMin, 0.1],
    ['dirt_texture', rMax, 0.1],
  ] as const) {
    const r = bakePbrSurfaceTile((worldRecipes.get(id) ?? structRecipes.get(id))!, 128).roughness;
    assert.ok(r.reduce((n, v) => n + (Math.abs(v - edge) <= 1e-4 ? 1 : 0), 0) / r.length < cap, id);
  }
  const oak = readRecordModule('canopy', readStd('world/leaf/canopy')).typedDesigns.get(
    'crown_oak',
  )!;
  assert.equal(oak.schema, 'leaf_cluster');
  const ln = bakePbrSurfaceTile(oak.value, 64).normals!;
  for (let i = 0; i < 4096; i++)
    assert.ok(Math.abs(Math.hypot(ln[i * 3]!, ln[i * 3 + 1]!, ln[i * 3 + 2]!) - 1) < 1e-4);
  assert.throws(() => surfaceSampler(worldRecipes.get('dirt_texture')!, undefined, 64, 'bad_id'));
  const specs =
    'wall_timber,0.00035,5e-5;wall_brick,0.00055,5e-5;road_cobble,0.00095,5e-5;terrain_meadow,0.00045,5e-5;metal_iron,0.00004,1e-5;glass_clear,0,1e-9';
  for (const row of specs.split(';')) {
    const [id, want, tol] = row.split(',');
    const pr = bindMaterialProfile(id!);
    const iso = pr.relief.freqUCyclesPerM === pr.relief.freqVCyclesPerM;
    let [s2, uD, vD] = [0, 0, 0];
    for (let i = 0; i < 16384; i++) {
      const [u, v, m] = [((i & 127) + 0.5) / 128, ((i >> 7) + 0.5) / 128, pr.relief.rmsHeightM];
      const a = sampleMicroRelief(u, v, 7, 128, pr, iso) * m;
      s2 += a * a;
      uD += Math.abs(sampleMicroRelief(u + 1 / 128, v, 7, 128, pr, iso) * m - a);
      vD += Math.abs(sampleMicroRelief(u, v + 1 / 128, 7, 128, pr, iso) * m - a);
    }
    assert.ok(Math.abs(Math.sqrt(s2 / 16384) - +want!) <= +tol!, id);
    if (id === 'wall_timber') assert.ok(vD > uD * 2, 'timber aniso');
  }
  const pl = bakePbrSurfaceTile(structRecipes.get('arch_plaster_clean_texture')!, 128);
  const [mH, mR] = [pl.height.reduce((a, b) => a + b), pl.roughness.reduce((a, b) => a + b)];
  let [cov, vh, vr] = [0, 0, 0];
  for (let i = 0; i < 16384; i++) {
    const [dh, dr] = [pl.height[i]! - mH / 16384, pl.roughness[i]! - mR / 16384];
    [cov, vh, vr] = [cov + dh * dr, vh + dh * dh, vr + dr * dr];
  }
  assert.ok(cov / Math.sqrt(vh * vr) < -0.2, 'plaster corr');
  const nArr = new Float32Array(768);
  for (let i = 0; i < 768; i += 3) nArr.set([0.5, 0, Math.sqrt(0.75)], i);
  const nS = tileSurfaceNormals(
    'o',
    new Map([['o', { ...bakePbrSurfaceTile(oak.value, 16), normals: nArr }]]),
    2,
  );
  assert.ok(Math.abs(Math.hypot(nS[0]!, nS[1]!, nS[2]!) - 1) < 1e-5 && nS[0]! > 0.7);
}
