import assert from 'node:assert/strict';
import {
  emitGlslCore,
  gf,
  gv,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
} from '../support/chromeHarness';
import { testWorldWater } from '../support/look';
import { registerTest } from '../support/pending';
import { evalWaterGerstner, WATER_MOTION_REFERENCE } from '../support/winding';
import { readRepo } from './harness';

const near = (a: number, b: number, eps = 1e-4, label = ''): void => {
  assert.ok(Number.isFinite(a) && Math.abs(a - b) <= eps, `${label}: ${a} vs ${b} (eps=${eps})`);
};

const waterLib = testWorldWater('sdkwateroptics.ashfox');

// Real Chrome WebGL2 execution of shipped water GLSL kernels (optics, caustics, foam, GGX, motion) + render.
registerTest(
  (async () => {
    const opticsGlsl = emitGlslCore('noise', 'waterOptics', 'waterSurface', 'waterMotion');
    const vertSrc = readRepo(
      'packages/library/sdk/three/adapters/v185/shaders/worldWater.vert.glsl',
    );
    const waveFadeFn = vertSrc.match(/float waveFade\(float meters\)\s*\{[^}]+\}/)![0];

    const norm = (v: readonly number[]) => {
      const l = Math.hypot(...v);
      return v.map((x) => x / l);
    };
    const up = [0, 1, 0];
    const ggxCases: readonly [string, readonly number[], readonly number[], boolean][] = [
      ['exact grazing', [1, 0, 0], [-1, 0, 0], false],
      ['light below', norm([0.3, 1, 0]), norm([0.2, -1, 0]), false],
      ['zero dirs', [0, 0, 0], [0, 0, 0], false],
      ['mirror reflection', norm([0.4, 1, 0]), norm([-0.4, 1, 0]), true],
    ];

    const p1 = ggxCases.map(
      ([, v, l]) =>
        `vec4(ashfoxGgxToksvigSpec(${gv(up)}, ${gv(v)}, ${gv(l)}, 0.08, 30.0, vec2(60.0, 0.25)), 0.0, 0.0, 1.0)`,
    );
    const clearExt = waterLib.presets.clear_lake.extinctionPerMeter;
    const oceanExt = waterLib.presets.deep_ocean.extinctionPerMeter;
    const oceanScatter = waterLib.presets.deep_ocean.scatterAlbedo;
    const t0 = p1.length;
    p1.push(
      `vec4(ashfoxWaterTransmittance(${gv(clearExt)}, 0.0, 0.0), 1.0)`,
      `vec4(ashfoxWaterTransmittance(${gv(oceanExt)}, 8.0, 9.0), 1.0)`,
      `vec4(ashfoxBeerLambertBody(vec3(0.9, 0.85, 0.7), ashfoxWaterSingleScatter(${gv(oceanScatter)}, vec3(1.0, 0.96, 0.88), vec3(0.45, 0.62, 0.82)), ashfoxWaterTransmittance(${gv(oceanExt)}, 8.0, 9.0)), 1.0)`,
      `vec4(ashfoxSchlickFresnel(1.0, 0.02, 0.96), ashfoxSchlickFresnel(0.0, 0.02, 0.96), ashfoxWaterSurfaceAlpha(vec3(1.0), 0.0, 0.06), softShoulderCap(vec3(1.78), 1.78).r)`,
    );

    const sunA = norm([0.7, 0.7, 0]);
    const nightSun = norm([0.5, -0.24, -0.5]);
    const p2 = [
      `vec4(ashfoxWaterRefractOffset(vec3(0.35, 0.88, -0.32), 0.0, 0.6, 24.0), ashfoxWaterRefractOffset(vec3(0.35, 0.88, -0.32), 0.25, 0.6, 24.0))`,
      `vec4(ashfoxWaterSunCaustics(vec3(1.0, -1.5, 1.0), 0.0, ${gv(sunA)}, 1.0, 1.0, ${gv(clearExt)}, 2.0), 0.0)`,
      `vec4(ashfoxWaterSunCaustics(vec3(1.0, -1.0, 1.0), 0.0, ${gv(nightSun)}, 1.0, 1.0, ${gv(clearExt)}, 2.0), 0.0)`,
      `vec4(ashfoxWaterFoam(0.04, vec2(2.3, 1.7), 0.8, 0.9, 0.0, 0.65, 0.38, 1.8), ashfoxWaterFoam(0.04, vec2(2.3, 1.7), 0.8, 0.0, 1.0, 0.65, 0.38, 1.8), waveFade(16.0), waveFade(56.0))`,
    ];

    const ref = WATER_MOTION_REFERENCE;
    const motionCases = [
      [ref, 0],
      [ref, 0.73],
      [{ ...ref, depth: 0 }, 0.73],
    ] as const;
    const p3 = motionCases.map(
      ([v, t]) =>
        `vec4(ashfoxWaterMotion(vec2(${gf(v.x)}, ${gf(v.z)}), vec2(${gf(v.fx)}, ${gf(v.fz)}), ${gf(v.depth * 64 + v.marine)}, vec2(${gf(v.cascX)}, ${gf(v.cascY)}), ${gv(v.motion!)}, ${gf(t)}, vec3(1.0, 0.0, 0.0)), 1.0)`,
    );

    const p4Glsl = `
vec4 ashfoxTestWaveSurface() {
  vec3 d;
  vec3 n;
  ashfoxWaterSurface(vec2(${gf(ref.x)}, ${gf(ref.z)}), vec2(${gf(ref.fx)}, ${gf(ref.fz)}), ${gf(ref.depth * 64 + ref.marine)}, vec2(${gf(ref.cascX)}, ${gf(ref.cascY)}), ${gv(ref.motion!)}, ${gf(0.73)}, vec3(0.0, 1.0, 0.0), d, n);
  return vec4(d, n.y);
}`;
    const p4Exprs = [
      `vec4(ashfoxWaterCausticDistanceFade(0.0), ashfoxWaterCausticDistanceFade(24.0), ashfoxWaterCausticDistanceFade(44.0), ashfoxWaterCausticDistanceFade(64.0))`,
      `ashfoxTestWaveSurface()`,
    ];
    const [r1, r2, r3, r4] = await runWebgl2Probes([
      { label: 'water-optics-1', glsl: opticsGlsl, main: probeSwitch(p1), count: p1.length },
      {
        label: 'water-optics-2',
        glsl: `${opticsGlsl}\n${waveFadeFn}`,
        main: probeSwitch(p2),
        count: p2.length,
      },
      { label: 'water-motion', glsl: opticsGlsl, main: probeSwitch(p3), count: p3.length },
      {
        label: 'water-surface-fade',
        glsl: `${opticsGlsl}\n${p4Glsl}`,
        main: probeSwitch(p4Exprs),
        count: p4Exprs.length,
      },
    ]);

    ggxCases.forEach(([label, , , contributes], i) => {
      const val = r1![i]![0];
      assert.ok(Number.isFinite(val) && (contributes ? val > 0 : val === 0), label);
    });
    near(r1![t0]![0], 1, 1e-5);
    assert.ok(r1![t0 + 1]![2] > r1![t0 + 1]![0]);
    assert.ok(r1![t0 + 2]![2] > r1![t0 + 2]![0] * 4);
    near(r1![t0 + 3]![0], 0.02, 1e-5);
    near(r1![t0 + 3]![3], 1.28, 1e-4);

    assert.deepEqual([r2![0]![0], r2![0]![1]], [0, 0]);
    assert.ok(Math.hypot(r2![0]![2], r2![0]![3]) > 0);
    assert.ok(r2![1]![1] > 0);
    assert.deepEqual([r2![2]![0], r2![2]![1], r2![2]![2]], [0, 0, 0]);
    assert.equal(r2![3]![0], 0);
    assert.ok(r2![3]![1] > 0);
    assert.equal(r2![3]![2], 1);
    assert.equal(r2![3]![3], 0);

    motionCases.forEach(([v, t], i) => {
      const disp = r3![i]!;
      const exp = evalWaterGerstner(v, t);
      near(v.x + disp[0], exp[0], 1e-4);
      near(v.y + disp[1], exp[1], 1e-4);
      near(v.z + disp[2], exp[2], 1e-4);
    });
    near(r4![0]![0], 1, 1e-5, 'caustic fade 0m');
    near(r4![0]![1], 1, 1e-5, 'caustic fade 24m');
    assert.ok(r4![0]![2] > 0 && r4![0]![2] < 1, 'caustic fade 44m');
    near(r4![0]![3], 0, 1e-5, 'caustic fade 64m');
    near(r4![1]![0], r3![1]![0], 1e-5, 'surface disp x matches motion');
    near(r4![1]![1], r3![1]![1], 1e-5, 'surface disp y matches motion');
    near(r4![1]![2], r3![1]![2], 1e-5, 'surface disp z matches motion');
    assert.ok(r4![1]![3] > 0.5 && r4![1]![3] <= 1, 'surface normal y valid');

    const pixels = await runBrowserModule<{
      day: number[];
      night: number[];
      clearMiss: number[];
      ash: number[];
      ashReplay: number[];
      glint: number[];
      ssrCut: number[];
      ssrSettled: number[];
      envValid: [number, number, number];
    }>(`
      import * as THREE from 'three';
      import { createAshfoxWaterMaterial, mountAshfoxWorldWater } from './packages/library/sdk/three/adapters/v185';
      export async function run() {
        const renderer = new THREE.WebGLRenderer({ antialias: false });
        renderer.setSize(32, 32);
        renderer.debug.checkShaderErrors = true;
        renderer.debug.onShaderError = (gl, p, v, f) => { throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || '')); };
        const scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
        cam.position.set(0, 3, 4); cam.lookAt(0, 0, 0);
        const geo = new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2);
        geo.setAttribute('_sky_edge', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 4).fill(1), 4));
        const mesh = new THREE.Mesh(geo);
        const mat = createAshfoxWaterMaterial(new Set([mesh]));
        mesh.material = mat; scene.add(mesh);
        const rt = new THREE.WebGLRenderTarget(32, 32, { type: THREE.FloatType });
        const readCenter = () => {
          renderer.setRenderTarget(rt); renderer.render(scene, cam);
          const buf = new Float32Array(4);
          renderer.readRenderTargetPixels(rt, 16, 16, 1, 1, buf);
          return Array.from(buf);
        };
        mat.uniforms.uSunDir.value.set(0.3, 0.75, 0.4).normalize();
        mat.uniforms.uSunColor.value.set(1, 0.96, 0.88);
        mat.uniforms.uSkyColor.value.set(0.35, 0.58, 0.88);
        const day = readCenter();
        mat.uniforms.uSunDir.value.set(0.3, -0.3, 0.4).normalize();
        mat.uniforms.uSunColor.value.set(0, 0, 0);
        mat.uniforms.uSkyColor.value.set(0.02, 0.03, 0.07);
        const night = readCenter();
        // Ashfall reflection miss: neutral achromatic aerial base overrides stale blue sky/horizon.
        cam.position.set(0, 0.65, 3.5); cam.lookAt(0, 0, -1.5);
        mat.uniforms.uSkyColor.value.set(0.047, 0.177, 0.543);
        mat.uniforms.uHorizonColor.value.set(0.624, 0.776, 0.93);
        mat.uniforms.uSunDir.value.set(0.3, 0.35, -0.8).normalize();
        mat.uniforms.uSunColor.value.set(1, 0.92, 0.82);
        const clearMiss = readCenter();
        mat.uniforms.uAerialHorizonBase.value.set(0.299, 0.288, 0.287);
        mat.uniforms.uAerialHorizonRayleigh.value.set(6.6, 5.4, 3.7);
        mat.uniforms.uAerialUpperRayleigh.value.set(4.2, 4.7, 4.2);
        mat.uniforms.uAerialFogDensity.value = 0.0035;
        const ash = readCenter(), ashReplay = readCenter();
        // Backlit low-sun HDR glitter path exceeds legacy 1.18 cap.
        mat.uniforms.uAerialHorizonBase.value.set(0.01, 0.005, 0.002);
        mat.uniforms.uCloudCoverage.value = 0.0;
        mat.uniforms.uSunDir.value.set(0, 0.168, -0.986).normalize();
        mat.uniforms.uSunColor.value.set(3.2, 2.8, 2.2);
        cam.position.set(0, 0.85, 3.5); cam.lookAt(0, 0, -1.5);
        const glint = readCenter();
        // Temporal validity separates camera-cut SSR history from settled frame.
        mat.uniforms.uSunColor.value.set(0, 0, 0);
        const ssrTex = new THREE.DataTexture(new Uint8Array([255, 40, 20, 255]), 1, 1);
        ssrTex.needsUpdate = true;
        mat.uniforms.uHasExternalSsr.value = 1;
        mat.uniforms.uSsrColorMap.value = ssrTex;
        mat.uniforms.uSsrWeight.value = 1;
        mat.uniforms.uReflTemporalValid.value = 0;
        const ssrCut = readCenter();
        mat.uniforms.uReflTemporalValid.value = 1;
        const ssrSettled = readCenter();
        // Clear -> overcast -> clear stale env-map validity without remounting.
        const envTex = new THREE.DataTexture(new Uint8Array([40, 90, 240, 255]), 1, 1);
        envTex.mapping = THREE.EquirectangularReflectionMapping; envTex.needsUpdate = true;
        const root = new THREE.Group();
        const m2 = new THREE.Mesh(geo.clone(), new THREE.MeshStandardMaterial({ name: 'world_water', envMap: envTex }));
        root.add(m2);
        const mounted = mountAshfoxWorldWater(root);
        mounted.update(0, { envMap: envTex, cloudCoverage: 0.1, rainIntensity: 0, daylight: 1 });
        const vClear1 = m2.material.uniforms.uEnvMapValidity.value;
        mounted.update(0, { cloudCoverage: 0.95, rainIntensity: 0.7, daylight: 1 });
        const vOvercast = m2.material.uniforms.uEnvMapValidity.value;
        mounted.update(0, { cloudCoverage: 0.1, rainIntensity: 0, daylight: 1 });
        const vClear2 = m2.material.uniforms.uEnvMapValidity.value;
        mounted.dispose(); m2.geometry.dispose(); envTex.dispose(); ssrTex.dispose();
        rt.dispose(); mat.dispose(); geo.dispose(); renderer.dispose();
        return { day, night, clearMiss, ash, ashReplay, glint, ssrCut, ssrSettled, envValid: [vClear1, vOvercast, vClear2] };
      }
    `);
    const luma = (p: number[]) => 0.2126 * p[0]! + 0.7152 * p[1]! + 0.0722 * p[2]!;
    assert.ok(luma(pixels.day) > luma(pixels.night) * 2 && luma(pixels.day) > 0.05);
    assert.deepEqual(pixels.ash, pixels.ashReplay, 'equal-input replay determinism');
    assert.ok(
      pixels.ash[2]! / pixels.ash[0]! < (pixels.clearMiss[2]! / pixels.clearMiss[0]!) * 0.92 &&
        pixels.ash[2]! <= pixels.ash[0]! * 1.05,
      `ashfall miss not blue: ash=${pixels.ash} clear=${pixels.clearMiss}`,
    );
    assert.ok(luma(pixels.glint) > 1.18, `HDR solar glint exceeds legacy cap: ${pixels.glint}`);
    assert.ok(pixels.ssrSettled[0]! > pixels.ssrCut[0]! + 0.05, 'temporal SSR gated on cut');
    assert.ok(
      pixels.envValid[0] > 0.9 && pixels.envValid[1] < 0.2 && pixels.envValid[2] > 0.9,
      `env validity clear->overcast->clear: ${pixels.envValid}`,
    );
    console.log('sdkwateroptics: real WebGL2 water optics, motion & render verified');
  })(),
);
