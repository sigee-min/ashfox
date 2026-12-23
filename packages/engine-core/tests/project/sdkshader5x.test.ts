import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import {
  buildChunkLodGroup,
  updateChunkLodByBounds,
} from '../../../../packages/library/sdk/three/adapters/v185';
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

// #3023: Shared world-space hex lattice contract for Three.js and surface recipes.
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
assert.ok(!threePom.includes('ashfoxBlockBlend'), 'three must delete ashfoxBlockBlend');
for (const sym of [
  'ashfoxHexPlaneUv',
  'ashfoxHexPlaneId',
  'ashfoxHexLattice',
  'ashfoxHexTap',
  'ashfoxLinMul',
  'ashfoxLinMulT',
]) {
  assert.ok(threePom.includes(sym), `three terrain shader must use ${sym}`);
}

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

// #3782: the r185 light chunk hooks on the stock chunk and on the one each CSM installs.
const lightHooksModule = String.raw`
import * as THREE from 'three';
import { CSMShader } from 'three/examples/jsm/csm/CSMShader.js';
${THREE_TEST_PRELUDE}
const throws = (call: () => unknown, message: RegExp) => {
  try { call(); } catch (e) { return ok(message.test(String(e)), String(e)); }
  throw new Error('no error for ' + message);
};
export function run(brokenStock: boolean) {
  const stock = THREE.ShaderChunk.lights_fragment_begin;
  const gone = (chunk: string) => chunk.replace('RE_Direct( directLight', 'RE_Gone( directLight');
  const load = () => require('./packages/library/sdk/three/adapters/v185/materialHookAdapter');
  if (brokenStock) {
    THREE.ShaderChunk.lights_fragment_begin = gone(stock);
    throws(load, /point light guard patch: expected 1 .* stock .* r185, found 0/);
    return eq(THREE.ShaderChunk.lights_fragment_begin, gone(stock), 'failed install');
  }
  const hooks = load().THREE_V185_MATERIAL_HOOKS;
  // x, y, z, intensity, range: lit, off, out of range, lit just inside its range.
  const lamps = [[-3, 1, 0, 8, 6], [3, 1, 0, 0, 6], [0, 9, 0, 8, 2], [0, 1, 3, 60, 1.1]];
  const draw = (cascaded: boolean, points: number[][], header = '', unpatched = false) => {
    const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
    renderer.setSize(64, 64, false);
    renderer.shadowMap.enabled = true;
    failOnShaderError(renderer);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(50, 1, 0.5, 200);
    camera.position.set(0, 8, 8);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    const material = new THREE.MeshStandardMaterial();
    const ground = new THREE.Mesh(new THREE.BoxGeometry(12, 1, 12), material);
    ground.receiveShadow = true;
    scene.add(ground);
    for (const [x, y, z, power, range] of points) {
      const lamp = new THREE.PointLight(0xffffff, power, range);
      lamp.position.set(x, y, z);
      scene.add(lamp);
    }
    if (points.length) scene.add(new THREE.SpotLight(0xffffff, 40));
    const down = new THREE.Vector3(0, -1, -0.2).normalize();
    if (cascaded) {
      const csm = hooks.createCsm({ camera, parent: scene, cascades: 2, lightDirection: down });
      csm.setupMaterial(material);
      csm.update();
    } else scene.add(new THREE.DirectionalLight(0xffffff, 2));
    const compile = material.onBeforeCompile;
    material.onBeforeCompile = (shader, r) => {
      compile.call(material, shader, r);
      shader.fragmentShader = header + shader.fragmentShader;
    };
    const patched = THREE.ShaderChunk.lights_fragment_begin;
    if (unpatched) THREE.ShaderChunk.lights_fragment_begin = cascaded ? CSMShader.lights_fragment_begin : stock;
    renderer.render(scene, camera);
    THREE.ShaderChunk.lights_fragment_begin = patched;
    const gl = renderer.getContext();
    const px = new Uint8Array(64 * 64 * 4);
    gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const sources = renderer.info.programs!.map((p) => gl.getShaderSource(p.fragmentShader)).join('');
    renderer.dispose();
    renderer.forceContextLoss();
    const guarded = sources.match(/if \( directLight\.visible \) RE_Direct/g)?.length ?? 0;
    return { px, guarded, light: px.reduce((sum, v, i) => (i % 4 === 3 ? sum : sum + v), 0) };
  };
  const noSun = '#define ASHFOX_POM_SHADOW_STEPS 1\nfloat ashfoxSunTransmission = 0.0;\n';
  const pcssShadow = '#define ASHFOX_CSM_PCSS\nfloat ashfoxGetCsmShadowPcss(sampler2DShadow m, vec2 s, float i, float b, float r, vec4 c) { return 0.0; }\n';
  for (const cascaded of [false, true]) {
    const before = draw(cascaded, lamps, '', true), after = draw(cascaded, lamps);
    ok(after.px.every((v, i) => Math.abs(v - before.px[i]!) <= 1), 'same picture ' + cascaded);
    eq(after.guarded, lamps.length, 'every point light and no spot light, cascaded ' + cascaded);
    ok(draw(cascaded, []).light > 0, 'sun ' + cascaded);
    eq(draw(cascaded, [], noSun).light, 0, 'sun transmission ' + cascaded);
  }
  eq(draw(true, [], pcssShadow).light, 0, 'cascades take the PCSS lookup when defined');
  const raw = CSMShader.lights_fragment_begin;
  const create = () => hooks.createCsm({ camera: new THREE.PerspectiveCamera(), parent: new THREE.Scene() });
  create();
  const once = THREE.ShaderChunk.lights_fragment_begin;
  create();
  eq(THREE.ShaderChunk.lights_fragment_begin, once, 'second creation');
  CSMShader.lights_fragment_begin = once;
  create();
  eq(THREE.ShaderChunk.lights_fragment_begin, once, 'patching twice');
  for (const [bad, message] of [
    [gone(raw), /point light guard patch: expected 1 .* CSM .* r185, found 0/],
    [raw.replace(/RE_Direct\( directLight[^;]*;/, '$&$&'), /point light guard .* found 2/],
    [raw.replace(/RE_Direct(?![\s\S]*RE_Direct\( directLight)/, 'RE_Gone'), /terrain sun .* found 4/],
    [raw.replace('vDirectionalShadowCoord[ i ] )', 'shadowCoord )'), /CSM PCSS .* found 2/],
  ] as const) {
    CSMShader.lights_fragment_begin = bad;
    throws(create, message);
    eq(THREE.ShaderChunk.lights_fragment_begin, bad, 'failed creation');
  }
}`;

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
    await runBrowserModule(`
import * as THREE from 'three';
import { createPomPassState, renderDecoupledNearScene, restorePomState, selectScenePomDepthVariants } from './packages/library/sdk/three/core/depthSurface/pomVariantPass';
import { getOrCreatePomDepthPair } from './packages/library/sdk/three/core/depthSurface/pomMaterials';
${THREE_TEST_PRELUDE}
export function run() {
  const r = new THREE.WebGLRenderer({ canvas: document.createElement('canvas'), antialias: false }), rt = new THREE.WebGLRenderTarget(64, 720);
  const ormh = new THREE.DataArrayTexture(new Uint8Array(1024), 16, 16, 1), px = new Uint8Array(4); r.setSize(64, 720, false); failOnShaderError(r); ormh.needsUpdate = true;
  const mat = (arr?: boolean) => Object.assign(new THREE.MeshStandardMaterial({ color: 0xffffff }), { userData: arr ? { ashfoxTerrainArray: { pomDepthM: [0.03] } } : { pomDepthM: 0.03 }, customProgramCacheKey: () => 'pomProbe|pom:1',
    onBeforeCompile: (sh: THREE.WebGLProgramParametersWithUniforms) => {
      sh.fragmentShader = '#define ASHFOX_POM_STEPS 20\\n#define ASHFOX_POM_SHADOW_STEPS 8\\n#define ASHFOX_POM_DEPTH_WRITE 1\\n' + sh.fragmentShader;
      if (arr) Object.assign(sh.uniforms, { uAshfoxTerrainOrmhArr: { value: ormh }, uAshfoxHasOrmhArr: { value: 1 }, uAshfoxPomDepth: { value: [new THREE.Vector4(0.03, 0, 0, 0), ...Array.from({ length: 63 }, () => new THREE.Vector4())] }, uAshfoxTerrainUvScale: { value: 1 } });
    } });
  const sc = new THREE.Scene(), st = createPomPassState(), rig = new THREE.Group(), look = [92.5, 0, -2.5] as const, pCam = () => new THREE.PerspectiveCamera(60, 64 / 720, 0.1, 200);
  const rigCam = pCam(), freeCam = pCam(), ortho = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 400), cube = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), mat());
  const tileGeo = new THREE.PlaneGeometry(24, 24, 12, 12).rotateX(-Math.PI / 2); tileGeo.setAttribute('uv1', new THREE.BufferAttribute(new Float32Array(tileGeo.attributes.position.count * 2), 2));
  const tile = new THREE.Mesh(tileGeo, mat(true)), probe = new THREE.Mesh(new THREE.PlaneGeometry(4, 4).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x00ff00 }));
  cube.position.set(100, 0, 0); tile.position.set(100, 0, 0); probe.position.set(92.5, -0.015, -2.5); rig.rotation.y = Math.PI / 2; rig.add(rigCam, ortho); sc.add(cube, tile, probe, rig);
  const cP = getOrCreatePomDepthPair(cube.material)!, tP = getOrCreatePomDepthPair(tile.material)!;
  const pick = (c: THREE.Camera, rp: readonly number[], cp: readonly number[], aim?: boolean) => {
    rig.position.set(rp[0]!, rp[1]!, rp[2]!); c.position.set(cp[0]!, cp[1]!, cp[2]!); if (aim) { sc.updateMatrixWorld(true); c.lookAt(...look); }
    sc.updateMatrixWorld(true); selectScenePomDepthVariants(st, r, sc, c); const d = st.nearDrawsTmp.find((x) => x.mesh === tile)?.partition;
    return [cube.material === cP.nearMat ? 'near' : cube.material === cP.midMat ? 'mid' : cube.material === cP.farMat ? 'far' : 'mixed', d ? [d.nearCount, d.midCount, d.farCount] : [0, 0, 0], tile.geometry.groups.length] as const;
  };
  for (const [exp, rp, cp, fc, mode] of [
    ['near', [100, 0, 0], [-4, 0, 0], [100, 0, 4]], ['mid', [100, 0, 6], [-4, 0, 0], [100, 0, 10]], ['far', [100, 0, 9], [-4, 0, 0], [100, 0, 13]],
    ['near', [100, 0, 200], [0, 0, 0], null, 'o'], ['tile', [200, 0, 0], [1, 1, -107.5], [92.5, 1, -1], 't'],
  ] as const) {
    const a = pick(mode === 'o' ? ortho : rigCam, rp, cp, mode === 't');
    if (mode === 't') {
      ok(a[1].every((c) => c > 0), 'expected mixed tiles: ' + JSON.stringify(a[1]));
      r.setRenderTarget(rt); renderDecoupledNearScene(st, r, sc, rigCam, false, false); r.autoClear = true; r.readRenderTargetPixels(rt, 32, 360, 1, 1, px); r.setRenderTarget(null); restorePomState(st);
      ok(px[1]! > 200 && px[0]! < 20 && tile.material === tP.nearMat && tile.geometry.groups.length === 0 && tile.geometry.drawRange.count === Infinity && probe.visible, 'depth/restore ' + JSON.stringify([...px, tile.geometry.groups.length, tile.geometry.drawRange.count, probe.visible]));
    } else { restorePomState(st); eq(a[0], exp, 'rig ' + exp); }
    if (fc) { const b = pick(freeCam, rp, fc, mode === 't'); restorePomState(st); eq(JSON.stringify(mode === 't' ? [b[1], b[2]] : b[0]), JSON.stringify(mode === 't' ? [a[1], a[2]] : a[0]), 'parity ' + exp); }
  }
  rt.dispose(); ormh.dispose(); r.dispose(); }`);
    for (const brokenStock of [true, false]) await runBrowserModule(lightHooksModule, brokenStock);
    console.log('sdkshader5x: chunk LOD, flora, hex parity & POM world camera verified');
  })(),
);
