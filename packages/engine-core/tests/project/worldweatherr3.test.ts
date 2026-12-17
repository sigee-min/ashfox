import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WeatherOcclusionMap } from '../../../../packages/library/sdk/three/adapters/v185';
import { THREE_V185_SHADERS } from '../../../../packages/library/sdk/three/adapters/v185/shaderAdapter';
import { environment } from '../../src/compiler/world/ambientDesign';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import { gf, gv, probeSwitch, runBrowserModule, runWebgl2Probes } from '../support/chromeHarness';
import { compileWithStdLook } from '../support/look';
import { registerTest } from '../support/pending';

const compileWeatherWorld = () => {
  const world = compileWithStdLook(
    parseWorldSource(
      `ashfox 1
world weather_r3 {
  terrain { size = 64u; chunk_size = 64u; seed = 11; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 28; elevation = 8; climate = temperate; blend = 6; }
}`,
      'weather_r3.ashfox',
    ),
  );
  const bundle = buildWorldGltfBundle(world);
  return {
    manifest: JSON.parse(bundle.manifestJson) as Record<string, unknown>,
    horizonB64: Buffer.from(bundle.horizonGlbBytes).toString('base64'),
  };
};

// 1. Pure data: reset after an expanded-range occlusion bake keeps packed bytes and decode range in sync.
const testOcclusionResetAfterExpandedBake = (): void => {
  let roofHeight = 28;
  const occ = new WeatherOcclusionMap({
    resolution: 64,
    spanM: 32,
    heightRange: [0, 16],
    queryHeight: (x, z) => (x >= 4 && x <= 12 && z >= 4 && z <= 12 ? roofHeight : 2),
  });
  occ.update(10, 10);
  assert.ok(Math.abs(occ.sampleHeight(8, 8) - 28) < 0.02);
  assert.equal(occ.isOccludedAt(8, 24, 8), true);

  occ.reset();
  assert.ok(Math.abs(occ.sampleHeight(8, 8) - 28) < 0.02);
  assert.equal(occ.isOccludedAt(8, 24, 8), true);
  const [minAfterReset, spanAfterReset] = occ.getHeightRange();
  assert.ok(minAfterReset + spanAfterReset >= 28);

  roofHeight = 4;
  assert.equal(occ.update(10, 10), true);
  assert.deepEqual(occ.getHeightRange(), [0, 16]);
  assert.ok(Math.abs(occ.sampleHeight(8, 8) - 4) < 0.02);
  assert.equal(occ.isOccludedAt(8, 24, 8), false);
  occ.dispose();
};

// 2. Real Chrome WebGL2: execute actual GLSL `isWeatherQuadOutsideFrustum` from `worldWeather.vert.glsl`.
const testWeatherQuadFrustumCullingGpu = async (): Promise<void> => {
  const vert = THREE_V185_SHADERS.worldWeatherVert;
  assert.doesNotMatch(vert, /mvCenter\.z\s*>\s*-0\.45/, 'no hardcoded -0.45m near cutoff');
  assert.doesNotMatch(vert, /clipCenter\.w\s*\+\s*1\./, 'no fixed clip-space padding');
  const fnMatch = /bool\s+isWeatherQuadOutsideFrustum\s*\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(vert);
  assert.ok(fnMatch, 'isWeatherQuadOutsideFrustum present in worldWeatherVert');

  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(0, 2, 0);
  camera.lookAt(0, 2, -10);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  const vm = camera.matrixWorldInverse.elements;
  const camRight = new THREE.Vector3(vm[0], vm[4], vm[8]);
  const camUp = new THREE.Vector3(vm[1], vm[5], vm[9]);
  const mat4 = (m: THREE.Matrix4) => `mat4(${m.elements.map(gf).join(', ')})`;

  const nearX = camRight.clone().multiplyScalar(0.02).toArray();
  const nearY = camUp.clone().multiplyScalar(0.55).toArray();
  const tinyY = camUp.clone().multiplyScalar(0.02).toArray();
  const dist = 5;
  const halfW = Math.tan(THREE.MathUtils.degToRad(30)) * dist * (16 / 9);
  const scaledX = camRight
    .clone()
    .multiplyScalar(0.14 * 3)
    .toArray();
  const scaledY = camUp
    .clone()
    .multiplyScalar(0.14 * 3)
    .toArray();

  const cases = [
    { ctr: [0, 2, -0.3], hx: nearX, hy: nearY, expected: 0 },
    { ctr: [0, 2, -0.02], hx: nearX, hy: tinyY, expected: 1 },
    { ctr: [halfW + 0.25, 2, -dist], hx: scaledX, hy: scaledY, expected: 0 },
    { ctr: [halfW + 1.0, 2, -dist], hx: scaledX, hy: scaledY, expected: 1 },
  ];
  const [rows] = await runWebgl2Probes([
    {
      label: 'weather-frustum',
      glsl:
        `const mat4 projectionMatrix = ${mat4(camera.projectionMatrix)};\n` +
        `const mat4 viewMatrix = ${mat4(camera.matrixWorldInverse)};\n` +
        fnMatch[0],
      main: probeSwitch(
        cases.map(
          (c) =>
            `vec4(isWeatherQuadOutsideFrustum(${gv(c.ctr)}, ${gv(c.hx)}, ${gv(c.hy)}) ? 1.0 : 0.0, 0.0, 0.0, 1.0)`,
        ),
      ),
      count: cases.length,
    },
  ]);
  cases.forEach((c, i) => assert.equal(rows![i]![0], c.expected, `frustum case ${i}`));
};

// 3. Real Chrome WebGL2: compiled world GLB via GLTFLoader, deterministic local rain,
//    direct weather.update() shared particle cap, load failure, remount & GPU teardown.
const testCompiledWeatherCapGpu = async (): Promise<void> => {
  const compiled = compileWeatherWorld();
  const res = await runBrowserModule<{ ok: boolean; glErr: number }, unknown>(
    `
    import * as THREE from 'three';
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { MeshoptDecoder } from 'meshoptimizer';
    import { LOOK_QUALITY_TIERS } from './packages/library/sdk/spec/look';
    import { createAshfoxRuntime } from './packages/library/sdk/three/adapters/v185';
    const b64Blob = (b64: string) => {
      const bin = atob(b64), out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return URL.createObjectURL(new Blob([out], { type: 'model/gltf-binary' }));
    };
    const sumInst = (g: THREE.Object3D | undefined): number => {
      let n = 0;
      g?.traverse((o) => {
        if (o instanceof THREE.Mesh && o.visible && o.geometry instanceof THREE.InstancedBufferGeometry && o.geometry.instanceCount > 0) n += o.geometry.instanceCount;
      });
      return n;
    };
    export async function run(p: any) {
      const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
      const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
      await MeshoptDecoder.ready;
      const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
      const horizonUrl = b64Blob(p.compiled.horizonB64);
      const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(48, 48, false);
      const gl = renderer.getContext();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 200);
      cam.position.set(0, 3, 14); cam.lookAt(0, 3, 0);
      { const ws = new THREE.Scene(), wb = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()); ws.add(wb); renderer.render(ws, cam); wb.geometry.dispose(); wb.material.dispose(); }
      const baseTex = renderer.info.memory.textures;
      const baseGeo = renderer.info.memory.geometries;
      const readPx = (scene: THREE.Scene, c: THREE.Camera) => {
        renderer.setClearColor(0x000000, 1); renderer.render(scene, c);
        const px = new Uint8Array(48 * 48 * 4);
        gl.readPixels(0, 0, 48, 48, gl.RGBA, gl.UNSIGNED_BYTE, px);
        return px;
      };
      const mkManifest = (emitters: any[]) => ({
        ...p.compiled.manifest,
        horizonFile: horizonUrl,
        chunks: [],
        worldState: {
          defaultStage: 'noon',
          timeStages: [{ stage: 'noon', sunElevationDeg: 55, sunAzimuthDeg: 180, skyColor: '#4c88d4', horizonColor: '#c4def5', fogColor: '#cfe4f7', fogDensity: 0.001, ambientRgb: [0.9, 0.92, 0.96] }],
          weatherPresets: p.profiles,
          nightLights: [],
          life: { ambientPresets: p.presets, ambientEmitters: emitters, residents: [], residentModels: [], animals: [], flocks: [] },
        },
      });
      try {
        // Load failure propagation.
        const badRt = createAshfoxRuntime({ scene: new THREE.Scene(), loader, renderer });
        let loadFailed = false;
        try {
          await badRt.loadWorld('bad', { manifest: { ...mkManifest([]), horizonFile: 'data:application/octet-stream;base64,bm90LWdsYg==' }, streamSidecars: false });
        } catch { loadFailed = true; }
        ok(loadFailed, 'corrupt horizon GLB load failure propagated');
        badRt.dispose();

        // Seeded local rain emitter parity + deterministic rendered frame.
        const runRain = async (seed: string) => {
          const scene = new THREE.Scene();
          const rt = createAshfoxRuntime({ scene, loader, renderer });
          const w = await rt.loadWorld('local_rain', {
            manifest: mkManifest([{ preset: 'rain', shape: 'box', min: [-8, 0, -8], max: [8, 12, 8], rateScale: 1, seed, stageMask: 15 }]),
            quality: 'high', enableAtmosphere: false, streamSidecars: false,
          });
          w.setWeather('rain'); w.update(10, cam);
          const count = sumInst(w.root.getObjectByName('ashfoxWorldParticles'));
          const px = readPx(scene, cam);
          w.dispose(); rt.dispose();
          return { count, px };
        };
        const r1 = await runRain('greenhouse_rain');
        const r2 = await runRain('weather_greenhouse_rain');
        const r1Again = await runRain('greenhouse_rain');
        ok(r1.count > 0, 'rain instances > 0');
        eq(r2.count, r1.count, 'weather_-prefixed seed matches');
        ok(r1.px.every((v, i) => v === r1Again.px[i]), 'remounted rain frame deterministic');

        // Direct world.weather.update() enforces shared particle cap across mobile & high.
        const spec = LOOK_QUALITY_TIERS.mobile;
        for (const tier of ['mobile', 'high'] as const) {
          const dense: any[] = Array.from({ length: 40 }, (_, i) => ({
            preset: 'leaf_fall', shape: 'box', min: [-8, 0, -8], max: [8, 8, 8], rateScale: 8, seed: 'dense_leaf_' + i, stageMask: 15,
          }));
          if (tier === 'mobile') {
            for (let i = 0; i < 20; i += 1) dense.push({ preset: 'ember', shape: 'point', position: [0, 3, 0], rateScale: 4, seed: 'dense_ember_' + i, stageMask: 15 });
          }
          const scene = new THREE.Scene();
          const rt = createAshfoxRuntime({ scene, loader, renderer });
          const world = await rt.loadWorld('cap', { manifest: mkManifest(dense), quality: tier, enableAtmosphere: false, streamSidecars: false });
          world.update(0.016, cam);
          const ambient = world.root.getObjectByName('ashfoxWorldParticles')!;
          const weather = world.weather!.group;
          const boxes = ambient.getObjectByName('ashfoxWorldParticles_cross_card_alpha')!;
          if (tier === 'high') {
            ok(sumInst(ambient) > spec.ambientParticlesMax, 'high exceeds mobile cap');
            world.weather!.setQuality('mobile');
          } else eq(sumInst(boxes), 896, 'mobile boxes dry');
          eq(sumInst(ambient), spec.ambientParticlesMax, 'ambient at cap');
          eq(sumInst(weather), 0, 'weather 0 dry');

          world.setWetness({ rainIntensity: 1 });
          world.weather!.update(0.016, 'noon', { x: 1, z: 0 }, cam);
          const wDrawn = sumInst(weather), aDrawn = sumInst(ambient);
          eq(wDrawn, spec.weatherParticlesMax, 'weather drawn at cap');
          if (tier === 'mobile') eq(sumInst(boxes), 0, 'mobile boxes yielded in rain');
          eq(aDrawn, spec.ambientParticlesMax - wDrawn, 'ambient yielded to weather');
          const wetPx = readPx(scene, cam);
          ok(wetPx.some((v, i) => i % 4 !== 3 && v > 0), 'wet weather rendered lit pixels');

          world.setWetness({ rainIntensity: 0 });
          world.weather!.update(0.016, 'noon', { x: 1, z: 0 }, cam);
          eq(sumInst(weather), 0, 'dry clears weather');
          eq(sumInst(ambient), spec.ambientParticlesMax, 'dry restores ambient');
          world.dispose(); rt.dispose();
        }
        eq(renderer.info.memory.textures - baseTex, 0, 'zero leaked GPU textures');
        eq(renderer.info.memory.geometries - baseGeo, 0, 'zero leaked GPU geometries');
        return { ok: true, glErr: gl.getError() };
      } finally {
        URL.revokeObjectURL(horizonUrl);
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
    `,
    {
      compiled,
      profiles: Object.values(environment.profiles),
      presets: {
        leaf_fall: {
          spawnRate: 20,
          lifetime: 2,
          sizeStart: 0.14,
          sizeEnd: 0.1,
          colorStart: '#ffffff',
          colorEnd: '#cccccc',
          alphaStart: 0.8,
          alphaEnd: 0,
          blend: 'alpha',
          buoyancy: -0.2,
          drag: 0.5,
          windCoupling: 0.4,
          curlStrength: 0.2,
          lit: true,
          emissiveGain: 0,
          softFade: 0.2,
          sprite: 'cross_card',
        },
        ember: {
          spawnRate: 20,
          lifetime: 2,
          sizeStart: 0.14,
          sizeEnd: 0.1,
          colorStart: '#ffffff',
          colorEnd: '#cccccc',
          alphaStart: 0.8,
          alphaEnd: 0,
          blend: 'additive',
          buoyancy: 0.4,
          drag: 0.5,
          windCoupling: 0.4,
          curlStrength: 0.2,
          lit: false,
          emissiveGain: 0,
          softFade: 0.2,
          sprite: 'puff',
        },
        rain: {
          spawnRate: 20,
          lifetime: 0.7,
          sizeStart: 0.14,
          sizeEnd: 0.1,
          colorStart: '#ffffff',
          colorEnd: '#cccccc',
          alphaStart: 0.8,
          alphaEnd: 0,
          blend: 'alpha',
          buoyancy: -14,
          drag: 0.5,
          windCoupling: 0.4,
          curlStrength: 0.2,
          lit: true,
          emissiveGain: 0,
          softFade: 0.2,
          sprite: 'shard',
        },
        snow: {
          spawnRate: 20,
          lifetime: 4,
          sizeStart: 0.14,
          sizeEnd: 0.1,
          colorStart: '#ffffff',
          colorEnd: '#cccccc',
          alphaStart: 0.8,
          alphaEnd: 0,
          blend: 'alpha',
          buoyancy: -1.4,
          drag: 0.5,
          windCoupling: 0.4,
          curlStrength: 0.2,
          lit: true,
          emissiveGain: 0,
          softFade: 0.2,
          sprite: 'puff',
        },
        splash: {
          spawnRate: 20,
          lifetime: 0.35,
          sizeStart: 0.14,
          sizeEnd: 0.1,
          colorStart: '#ffffff',
          colorEnd: '#cccccc',
          alphaStart: 0.8,
          alphaEnd: 0,
          blend: 'alpha',
          buoyancy: -8,
          drag: 0.5,
          windCoupling: 0.4,
          curlStrength: 0.2,
          lit: true,
          emissiveGain: 0,
          softFade: 0.2,
          sprite: 'puff',
        },
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.glErr, 0);
};

const run = async (): Promise<void> => {
  testOcclusionResetAfterExpandedBake();
  await testWeatherQuadFrustumCullingGpu();
  await testCompiledWeatherCapGpu();
  console.log(
    'worldweatherr3: occlusion + real WebGL2 GLSL frustum & compiled world weather cap verified',
  );
};

registerTest(run());
