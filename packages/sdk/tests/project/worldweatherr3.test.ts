import assert from 'node:assert/strict';
import * as THREE from 'three';
import { THREE_V185_SHADERS } from '../../../library/sdk/three/adapters/v185/shaderAdapter';
import {
  gf,
  gv,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
  THREE_TEST_PRELUDE,
} from '../../../engine-core/tests/support/chromeHarness';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { makeWeatherParticlePresets } from '../support/worldatmo';

// Real Chrome WebGL2: execute actual GLSL `isWeatherQuadOutsideFrustum` from `worldWeather.vert.glsl`.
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

// 3. Real Chrome WebGL2: deterministic local rain and the particle cap that the weather and the
//    emitters of a world share, through the two controllers a world wires to one budget.
const testWeatherCapGpu = async (): Promise<void> => {
  const res = await runBrowserModule<{ ok: boolean; glErr: number }, unknown>(
    `
    import * as THREE from 'three';
    import { LOOK_QUALITY_TIERS } from './packages/library/sdk/spec/look';
    import { WetnessController } from './packages/library/sdk/spec/wetness';
    import { createWorldParticleBudget, createWorldParticlesController, createWorldWeatherController } from './packages/library/sdk/three/adapters/v185';
    ${THREE_TEST_PRELUDE}
    const sumInst = (g: THREE.Object3D | undefined): number => {
      let n = 0;
      g?.traverse((o) => {
        if (o instanceof THREE.Mesh && o.visible && o.geometry instanceof THREE.InstancedBufferGeometry && o.geometry.instanceCount > 0) n += o.geometry.instanceCount;
      });
      return n;
    };
    export async function run(p: any) {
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
      const wind = { x: 1, z: 0 };
      try {
        const runRain = (seed: string) => {
          const scene = new THREE.Scene();
          const rain = { preset: 'rain', shape: 'box', min: [-8, 0, -8], max: [8, 12, 8], rateScale: 1, seed, stageMask: 15 } as const;
          const particles = createWorldParticlesController(scene, [rain], { quality: 'high', presets: p.presets });
          particles.update(10, 'noon', wind, cam.position, cam, undefined, 'rain');
          const out = { count: sumInst(particles.group), px: readPx(scene, cam) };
          particles.dispose();
          return out;
        };
        const r1 = runRain('greenhouse_rain');
        const r2 = runRain('weather_greenhouse_rain');
        const r1Again = runRain('greenhouse_rain');
        ok(r1.count > 0, 'rain instances > 0');
        eq(r2.count, r1.count, 'weather_-prefixed seed matches');
        ok(r1.px.every((v, i) => v === r1Again.px[i]), 'remounted rain frame deterministic');

        const spec = LOOK_QUALITY_TIERS.mobile;
        for (const tier of ['mobile', 'high'] as const) {
          const dense: any[] = Array.from({ length: 40 }, (_, i) => ({
            preset: 'leaf_fall', shape: 'box', min: [-8, 0, -8], max: [8, 8, 8], rateScale: 8, seed: 'dense_leaf_' + i, stageMask: 15,
          }));
          if (tier === 'mobile') {
            for (let i = 0; i < 20; i += 1) dense.push({ preset: 'ember', shape: 'point', position: [0, 3, 0], rateScale: 4, seed: 'dense_ember_' + i, stageMask: 15 });
          }
          const scene = new THREE.Scene();
          const wetness = new WetnessController();
          const particleBudget = createWorldParticleBudget(tier);
          const particles = createWorldParticlesController(scene, dense, { quality: tier, presets: p.presets, particleBudget });
          const controller = createWorldWeatherController(scene, { quality: tier, wetness, particleBudget });
          particles.update(0.016, 'noon', wind, cam.position, cam);
          const ambient = particles.group, weather = controller.group;
          const boxes = ambient.getObjectByName('ashfoxWorldParticles_cross_card_alpha')!;
          if (tier === 'high') {
            ok(sumInst(ambient) > spec.ambientParticlesMax, 'high exceeds mobile cap');
            controller.setQuality('mobile');
          } else eq(sumInst(boxes), 896, 'mobile boxes dry');
          eq(sumInst(ambient), spec.ambientParticlesMax, 'ambient at cap');
          eq(sumInst(weather), 0, 'weather 0 dry');

          wetness.setWetness({ rainIntensity: 1 });
          controller.update(0.016, 'noon', wind, cam);
          const wDrawn = sumInst(weather), aDrawn = sumInst(ambient);
          eq(wDrawn, spec.weatherParticlesMax, 'weather drawn at cap');
          if (tier === 'mobile') eq(sumInst(boxes), 0, 'mobile boxes yielded in rain');
          eq(aDrawn, spec.ambientParticlesMax - wDrawn, 'ambient yielded to weather');
          ok(readPx(scene, cam).some((v, i) => i % 4 !== 3 && v > 0), 'wet weather rendered lit pixels');

          wetness.setWetness({ rainIntensity: 0 });
          controller.update(0.016, 'noon', wind, cam);
          eq(sumInst(weather), 0, 'dry clears weather');
          eq(sumInst(ambient), spec.ambientParticlesMax, 'dry restores ambient');
          particles.dispose(); controller.dispose();
        }
        eq(renderer.info.memory.textures - baseTex, 0, 'zero leaked GPU textures');
        eq(renderer.info.memory.geometries - baseGeo, 0, 'zero leaked GPU geometries');
        return { ok: true, glErr: gl.getError() };
      } finally {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
    `,
    { presets: makeWeatherParticlePresets() },
  );
  assert.equal(res.ok, true);
  assert.equal(res.glErr, 0);
};

const run = async (): Promise<void> => {
  await testWeatherQuadFrustumCullingGpu();
  await testWeatherCapGpu();
  console.log('worldweatherr3: real WebGL2 GLSL frustum culling & shared particle cap verified');
};

registerTest(run());
