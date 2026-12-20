import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import {
  buildChunkLodGroup,
  updateChunkLodByBounds,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { generateRuntimeSdk } from '../../src';
import { readRecordModule } from '../../src/project/stdlib/records';
import { surfaceSampler } from '../../src/textures/surface/surfaceField';
import {
  emitGlslCore,
  gf,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
  THREE_TEST_PRELUDE,
} from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { readRepo } from './harness';

// Three chunk LOD keeps sibling ground flora visible at 80m/120m and culls past 132m.
const worldRoot = new THREE.Group();
const chunk = new THREE.Group();
chunk.name = 'c_0_0';
const mk = (name: string, userData: Record<string, unknown>) =>
  Object.assign(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()), {
    name,
    userData,
  });
const lod0 = mk('c_0_0_LOD0', { ashfoxTier: 0 });
const lod1 = mk('c_0_0_LOD1', { ashfoxTier: 1 });
const flora = mk('c_0_0_LOD0_flora', { ashfoxRole: 'flora_ground', cullDistanceM: 132 });
chunk.add(lod0, lod1, flora);
worldRoot.add(chunk);
const lod = buildChunkLodGroup(chunk)!;
lod.levels[0]!.distance = 0;
lod.levels[1]!.distance = 40;
const meta = {
  cx: 0,
  cz: 0,
  boundsMin: [0, 0, 0] as readonly [number, number, number],
  boundsMax: [64, 16, 64] as readonly [number, number, number],
  heightMin: 0,
  heightMax: 16,
};
const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 500);
for (const [z, l0, l1, fl] of [
  [-80, false, true, true],
  [-120, false, true, true],
  [-140, false, true, false],
] as const) {
  cam.position.set(32, 8, z);
  cam.updateMatrixWorld(true);
  updateChunkLodByBounds(lod, meta, worldRoot, cam);
  assert.deepEqual([lod0.visible, lod1.visible, flora.visible], [l0, l1, fl]);
}

// #3023: Shared world-space hex lattice contract across Three, Godot, Unity and surface recipes.
const terrainSrc = readRepo('packages/library/std/world/surface/terrain.ashfox');
for (const id of [
  'GrassTopSurface',
  'GrassTopTropicalSurface',
  'MossSurface',
  'TundraLichenSurface',
  'DirtSurface',
  'BeachSandSurface',
  'SnowTopSurface',
  'VolcanicAshSurface',
  'TerracottaSurface',
  'AlpineRockSurface',
  'RiverbedPebbleSurface',
]) {
  const m = terrainSrc.match(new RegExp(`export design ${id}[\\s\\S]*?variation = (\\w+);`));
  assert.equal(m?.[1], 'offset', `${id} must use continuous stochastic offset variation`);
}
for (const [id, expected] of [
  ['GrassSideSurface', 'none'],
  ['BridgeTimberSurface', 'none'],
  ['AsphaltCrosswalkSurface', 'none'],
  ['AsphaltLaneDashedSurface', 'none'],
  ['CobbleRoadSurface', 'rot4'],
  ['ConcreteSlabSurface', 'rot4'],
] as const) {
  const m = terrainSrc.match(new RegExp(`export design ${id}[\\s\\S]*?variation = (\\w+);`));
  assert.equal(m?.[1], expected, `${id} variation control must stay ${expected}`);
}

const threePom = readRepo('packages/library/sdk/three/adapters/v185/shaders/worldPom.glsl');
const gdTerrain = readRepo(
  'packages/library/sdk/godot/adapters/v4/shaders/ashfox_terrain_arr.gdshader',
);
const csTerrain = generateRuntimeSdk('unity', ['m']).find(
  (f) => f.fileName === 'AshfoxWorldTerrainArray.shader',
)!.content;
for (const [engine, src] of [
  ['three', threePom],
  ['godot', gdTerrain],
  ['unity', csTerrain],
] as const) {
  assert.ok(!src.includes('ashfoxBlockBlend'), `${engine} must delete ashfoxBlockBlend`);
  for (const sym of [
    'ashfoxHexPlaneUv',
    'ashfoxHexPlaneId',
    'ashfoxHexLattice',
    'ashfoxHexTap',
    'ashfoxLinMul',
    'ashfoxLinMulT',
  ]) {
    assert.ok(src.includes(sym), `${engine} terrain shader must use ${sym}`);
  }
}
assert.ok(gdTerrain.includes('textureGrad('), 'godot terrain uses explicit textureGrad');
assert.ok(csTerrain.includes('SampleGrad('), 'unity terrain uses explicit SampleGrad');

// Structured mineral surface replaces raw cloud fBM while preserving determinism & toroidal seams.
{
  const fbmRecipe = {
    size: 128 as const,
    seed: 7,
    ramp: ['#000000', '#ffffff'],
    contrast: 1,
    relief: 0.02,
    metallic: 0,
    roughness: { base: 0.88, from_height: 0 },
    layers: [
      {
        kernel: 'fbm' as const,
        scale: 6,
        rows: undefined,
        stagger: 0.5,
        octaves: 3,
        amount: 1,
        width: 1,
        phase: 0,
        pattern: 'vertical' as const,
        joint_depth: 0.5,
        lip: 0.22,
        amplitude: 0.08,
        under_ramp: undefined,
        under_roughness: undefined,
        under_seed: undefined,
        under_contrast: 1.35,
        border: 0.14,
        recess: 0.42,
      },
    ],
  };
  const samp = surfaceSampler(fbmRecipe);
  const sampB = surfaceSampler(fbmRecipe);
  for (const [x, y] of [
    [0, 17],
    [1, 63],
    [126, 91],
    [127, 4],
  ] as const) {
    const u = (x + 0.5) / 128;
    const v = (y + 0.5) / 128;
    assert.deepEqual(samp(u, v, 128), sampB(u, v, 128));
    assert.ok(Math.abs(samp(0, v, 128).height - samp(1, v, 128).height) < 1e-6);
    assert.ok(Math.abs(samp(u, 0, 128).height - samp(u, 1, 128).height) < 1e-6);
  }
  const texMod = readRecordModule(
    'packages/library/std/world/surface/textures.ashfox',
    fs.readFileSync('packages/library/std/world/surface/textures.ashfox', 'utf8'),
  );
  for (const id of ['grass_top_texture', 'grass_top_tropical_texture'] as const) {
    const design = texMod.typedDesigns.get(id)!;
    assert.equal(design.schema, 'surface_texture');
    const turf = surfaceSampler(design.value);
    assert.ok(Math.abs(turf(0, 0.37, 128).height - turf(1, 0.37, 128).height) < 1e-6);
    assert.ok(Math.abs(turf(0.41, 0, 128).height - turf(0.41, 1, 128).height) < 1e-6);
  }
}

// Real Chrome WebGL2 parity check on hex lattice weights, negative coords, derivatives & 6m macro signal.
registerTest(
  (async () => {
    const helper = `
vec4 probeHex(vec2 wp, vec2 dx, vec2 dy, uint mask) {
  ivec2 v1, v2, v3; vec3 w;
  ashfoxHexLattice(wp, v1, v2, v3, w);
  vec2 tx, ty; vec4 lin;
  ashfoxHexTap(wp, dx, dy, v1, 2, mask, tx, ty, lin);
  return vec4(w.x + w.y + w.z, length(tx) / length(dx), length(ty) / length(dy), dot(tx, ty) - dot(dx, dy));
}
vec4 probeMacro(float x) {
  return vec4(
    ashfoxSurfaceMacroSignal(vec3(x, 0.0, 0.0), vec2(24.0, 96.0)),
    ashfoxSurfaceMacroSignal(vec3(x + 3.0, 0.0, 0.0), vec2(24.0, 96.0)),
    ashfoxSurfaceMacroSignal(vec3(-x, 0.0, 0.0), vec2(24.0, 96.0)),
    0.0
  );
}`;
    const dx = [0.031, -0.017] as const;
    const dy = [0.013, 0.043] as const;
    const coords = [
      [-12.37, -7.81],
      [-0.01, 0.01],
      [0.0, 0.0],
      [1.0, 2.0],
      [63.99, -64.01],
    ] as const;
    const probes = [
      ...coords.map(
        ([x, z]) =>
          `probeHex(vec2(${gf(x)}, ${gf(z)}), vec2(${gf(dx[0])}, ${gf(dx[1])}), vec2(${gf(dy[0])}, ${gf(dy[1])}), 4u)`,
      ),
      `probeHex(vec2(-3.2, 5.7), vec2(${gf(dx[0])}, ${gf(dx[1])}), vec2(${gf(dy[0])}, ${gf(dy[1])}), 3u)`,
      `probeMacro(2.0)`,
    ];
    const [rows] = await runWebgl2Probes([
      {
        label: 'sdkshader5x-hex-parity',
        glsl: `${emitGlslCore('noise', 'surface')}\n${helper}`,
        main: probeSwitch(probes),
        count: probes.length,
      },
    ]);
    for (let i = 0; i < coords.length + 1; i += 1) {
      const [wSum, rx, ry, dotErr] = rows![i]!;
      assert.ok(Math.abs(wSum! - 1.0) < 1e-5, `hex weight sum=${wSum}`);
      assert.ok(Math.abs(rx! - 1.0) < 5e-4 && Math.abs(ry! - 1.0) < 5e-4, `grad scale ${rx},${ry}`);
      assert.ok(Math.abs(dotErr!) < 1e-5, `grad dot drift=${dotErr}`);
    }
    const [m0, m3, mNeg] = rows![rows!.length - 1]!;
    assert.ok(
      Math.abs(m0! - m3!) > 0.02,
      `expected 4-8m macro variation between 2m and 5m: ${m0} vs ${m3}`,
    );
    assert.ok(mNeg! >= -1.0 && mNeg! <= 1.0);
    // #3236: POM depth/tile variant selection uses camera world position via worldFrame.
    const pom = await runBrowserModule<{
      variants: string[];
      parity: boolean;
      tileCounts: number[];
      tileParity: boolean;
      ortho: string;
      depthPx: number[];
      restored: boolean;
    }>(`
import * as THREE from 'three';
import { createPomPassState, renderDecoupledNearScene, restorePomState, selectScenePomDepthVariants } from './packages/library/sdk/three/core/depthSurface/pomVariantPass';
import { getOrCreatePomDepthPair } from './packages/library/sdk/three/core/depthSurface/pomMaterials';
${THREE_TEST_PRELUDE}
export function run() {
  const renderer = new THREE.WebGLRenderer({ canvas: document.createElement('canvas'), antialias: false });
  renderer.setSize(64, 720, false); failOnShaderError(renderer);
  const ormh = new THREE.DataArrayTexture(new Uint8Array(16 * 16 * 4), 16, 16, 1); ormh.needsUpdate = true;
  const makeMat = (depth: number, arr?: boolean) => {
    const m = new THREE.MeshStandardMaterial({ color: 0xffffff });
    m.userData = arr ? { ashfoxTerrainArray: { pomDepthM: [depth] } } : { pomDepthM: depth };
    m.customProgramCacheKey = () => 'pomProbe|pom:1';
    m.onBeforeCompile = (sh) => {
      sh.fragmentShader = '#define ASHFOX_POM_STEPS 20\\n#define ASHFOX_POM_SHADOW_STEPS 8\\n#define ASHFOX_POM_DEPTH_WRITE 1\\n' + sh.fragmentShader;
      if (arr) Object.assign(sh.uniforms, { uAshfoxTerrainOrmhArr: { value: ormh }, uAshfoxHasOrmhArr: { value: 1 }, uAshfoxPomDepth: { value: [new THREE.Vector4(depth, 0, 0, 0), ...Array.from({ length: 63 }, () => new THREE.Vector4())] }, uAshfoxTerrainUvScale: { value: 1 } });
    };
    return m;
  };
  const sc = new THREE.Scene(), state = createPomPassState();
  const cube = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), makeMat(0.03)); cube.position.set(100, 0, 0); sc.add(cube);
  const pair = getOrCreatePomDepthPair(cube.material as THREE.Material)!;
  const kind = (m: THREE.Mesh, p: typeof pair) => m.material === p.nearMat ? 'near' : m.material === p.midMat ? 'mid' : m.material === p.farMat ? 'far' : 'mixed';
  const rig = new THREE.Group(); rig.rotation.y = Math.PI / 2; sc.add(rig);
  const rigCam = new THREE.PerspectiveCamera(60, 64 / 720, 0.1, 200), freeCam = new THREE.PerspectiveCamera(60, 64 / 720, 0.1, 200);
  rig.add(rigCam); rigCam.position.set(-4, 0, 0);
  const pick = (r: number[], f: number[], m: THREE.Mesh, p: typeof pair) => {
    rig.position.set(r[0]!, r[1]!, r[2]!); freeCam.position.set(f[0]!, f[1]!, f[2]!); sc.updateMatrixWorld(true);
    selectScenePomDepthVariants(state, renderer, sc, rigCam); const a = kind(m, p); restorePomState(state);
    selectScenePomDepthVariants(state, renderer, sc, freeCam); const b = kind(m, p); restorePomState(state);
    return [a, b] as const;
  };
  const rows = [pick([100, 0, 0], [100, 0, 4], cube, pair), pick([100, 0, 6], [100, 0, 10], cube, pair), pick([100, 0, 9], [100, 0, 13], cube, pair)];
  const planeGeo = new THREE.PlaneGeometry(24, 24, 12, 12); planeGeo.rotateX(-Math.PI / 2);
  planeGeo.setAttribute('uv1', new THREE.BufferAttribute(new Float32Array(planeGeo.attributes.position.count * 2), 2));
  const tileMesh = new THREE.Mesh(planeGeo, makeMat(0.03, true)); tileMesh.position.set(100, 0, 0); sc.add(tileMesh);
  const probe = new THREE.Mesh(new THREE.PlaneGeometry(4, 4).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x00ff00 }));
  probe.position.set(92.5, -0.015, -2.5); sc.add(probe);
  const tPair = getOrCreatePomDepthPair(tileMesh.material as THREE.Material)!;
  rig.position.set(200, 0, 0); rigCam.position.set(1.0, 1.0, -107.5); sc.updateMatrixWorld(true);
  rigCam.lookAt(new THREE.Vector3(92.5, 0, -2.5)); rigCam.updateMatrixWorld(true);
  selectScenePomDepthVariants(state, renderer, sc, rigCam); restorePomState(state);
  selectScenePomDepthVariants(state, renderer, sc, rigCam);
  const gA = tileMesh.geometry.groups.map((g) => g.count);
  const nearA = state.nearDrawsTmp.find((d) => d.mesh === tileMesh)?.partition;
  const tileCounts = nearA ? [nearA.nearCount, nearA.midCount, nearA.farCount] : [0, 0, 0];
  const rt = new THREE.WebGLRenderTarget(64, 720); renderer.setRenderTarget(rt);
  renderDecoupledNearScene(state, renderer, sc, rigCam, false, false); renderer.autoClear = true;
  const px = new Uint8Array(4); renderer.readRenderTargetPixels(rt, 32, 360, 1, 1, px); renderer.setRenderTarget(null);
  restorePomState(state);
  const restored = tileMesh.material === tPair.nearMat && tileMesh.geometry.groups.length === 0 && tileMesh.geometry.drawRange.count === Infinity && probe.visible;
  freeCam.position.set(92.5, 1.0, -1.0); freeCam.lookAt(92.5, 0, -2.5); freeCam.updateMatrixWorld(true);
  selectScenePomDepthVariants(state, renderer, sc, freeCam);
  const nearB = state.nearDrawsTmp.find((d) => d.mesh === tileMesh)?.partition;
  const tileParity = !!nearA && !!nearB && nearA.nearCount === nearB.nearCount && nearA.midCount === nearB.midCount && nearA.farCount === nearB.farCount && gA.length === tileMesh.geometry.groups.length;
  restorePomState(state);
  const orthoRig = new THREE.Group(); orthoRig.position.set(100, 0, 200); sc.add(orthoRig);
  const orthoCam = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 400); orthoRig.add(orthoCam);
  selectScenePomDepthVariants(state, renderer, sc, orthoCam); const ortho = kind(cube, pair); restorePomState(state);
  rt.dispose(); ormh.dispose(); renderer.dispose();
  return { variants: rows.map((r) => r[0]), parity: rows.every((r) => r[0] === r[1]), tileCounts, tileParity, ortho, depthPx: [...px], restored };
}`);
    assert.deepEqual(pom.variants, ['near', 'mid', 'far']);
    assert.equal(pom.parity, true);
    assert.ok(
      pom.tileCounts.every((c) => c > 0),
      `expected mixed tiles: ${JSON.stringify(pom.tileCounts)}`,
    );
    assert.equal(pom.tileParity, true);
    assert.equal(pom.ortho, 'near');
    assert.ok(
      pom.depthPx[1]! > 200 && pom.depthPx[0]! < 20,
      `expected displaced POM depth to reveal recessed probe: ${JSON.stringify(pom.depthPx)}`,
    );
    assert.equal(pom.restored, true);
    console.log(
      'sdkshader5x: chunk LOD, ground flora cull, hex terrain parity & POM world camera verified',
    );
  })(),
);
