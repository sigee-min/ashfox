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
import { regionalFixture, REGIONAL_PAGE } from '../support/regionalworld';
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
    const sea = waterLib.presets.open_ocean;
    const t0 = p1.length;
    p1.push(
      `vec4(ashfoxWaterTransmittance(${gv(clearExt)}, 0.0, 0.0), 1.0)`,
      `vec4(ashfoxWaterTransmittance(${gv(oceanExt)}, 8.0, 9.0), 1.0)`,
      `vec4(ashfoxBeerLambertBody(vec3(0.9, 0.85, 0.7), ashfoxWaterSingleScatter(${gv(oceanScatter)}, vec3(1.0, 0.96, 0.88), vec3(0.45, 0.62, 0.82)), ashfoxWaterTransmittance(${gv(oceanExt)}, 8.0, 9.0)), 1.0)`,
      `vec4(ashfoxSchlickFresnel(1.0, 0.0203732), ashfoxSchlickFresnel(0.0, 0.0203732), ashfoxWaterSurfaceAlpha(vec3(1.0), 0.0, 0.06), softShoulderCap(vec3(1.78), 1.78).r)`,
      `vec4(ashfoxBeerLambertBody(vec3(0.9), ashfoxWaterSingleScatter(${gv(sea.scatterAlbedo)}, vec3(1.0, 0.96, 0.88), vec3(0.45, 0.62, 0.82)), ashfoxWaterTransmittance(${gv(sea.extinctionPerMeter)}, 400.0, 400.0)), 1.0)`,
    );

    const sunA = norm([0.7, 0.7, 0]);
    const nightSun = norm([0.5, -0.24, -0.5]);
    const p2 = [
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
        `vec4(ashfoxWaterMotion(vec2(${gf(v.x)}, ${gf(v.z)}), vec2(${gf(v.fx)}, ${gf(v.fz)}), ${gf(v.depth * 64 + v.marine)}, vec2(${gf(v.cascX)}, ${gf(v.cascY)}), ${gv(v.motion)}, ${gf(t)}, vec3(1.0, 0.0, 0.0)), 1.0)`,
    );

    const p4Glsl = `
vec4 ashfoxTestWaveSurface() {
  vec3 d;
  vec3 n;
  ashfoxWaterSurface(vec2(${gf(ref.x)}, ${gf(ref.z)}), vec2(${gf(ref.fx)}, ${gf(ref.fz)}), ${gf(ref.depth * 64 + ref.marine)}, vec2(${gf(ref.cascX)}, ${gf(ref.cascY)}), ${gv(ref.motion)}, ${gf(0.73)}, vec3(0.0, 1.0, 0.0), d, n);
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
    near(r1![t0 + 3]![0], 0.0203732, 1e-5);
    near(r1![t0 + 3]![1], 1.0, 1e-5);
    near(r1![t0 + 3]![3], 1.28, 1e-4);
    // Deep open ocean is b / c times irradiance; b of pure sea water: Smith & Baker 1981, Table I.
    [0.001 * 1.45, 0.0019 * 1.58, 0.0045 * 1.7].forEach((be, i) =>
      near(r1![t0 + 4]![i]!, be / sea.extinctionPerMeter[i]!, 1e-3, 'deep open ocean'),
    );

    assert.ok(r2![0]![1] > 0);
    assert.deepEqual([r2![1]![0], r2![1]![1], r2![1]![2]], [0, 0, 0]);
    assert.equal(r2![2]![0], 0);
    assert.ok(r2![2]![1] > 0);
    assert.equal(r2![2]![2], 1);
    assert.equal(r2![2]![3], 0);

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
      waterState: string;
      ssrFallback: number[];
      ssrCut: number[];
      ssrCut2: number[];
      ssrSettled: number[];
      ssrDepth: number[];
      foreground: number[][];
      snell: number[][];
      contact: number[];
      worldValid: number[];
      soloValid: number[];
      envValid: [number, number, number];
      poseWeather: number;
      underground: number;
      poseCellar: number[];
      poseParentIn: number[];
      poseDirectIn: number[];
      poseStillIn: number[];
      poseParentOut: number[];
      poseStillOut: number[];
      under: [number, string, string][];
      aer: Record<string, unknown>;
      cloudOpt: { p: number[][]; u: number[]; v: number[]; s: number[][] };
      cloudDetach: { states: unknown[]; px: number[][]; glErr: number; calls: number };
      glsl3Out: {
        linAces: number[];
        linNone: number[];
        directAces: number[];
        directNone: number[];
        occWater: number[];
        occPost: number[];
        errs: number[];
        linked: boolean;
      };
    }>(
      `
      import * as THREE from 'three';
      import { ASHFOX_WATER_COMPOSITE_LAYER } from './packages/library/sdk/spec/water';
      import { mountWater } from './packages/engine-core/tests/support/watermount';
      import { applyWaterSsrHandoff, createAshfoxRuntime, createAshfoxWaterMaterial, waterMaterialForGeometry } from './packages/library/sdk/three/adapters/v185';
      ${REGIONAL_PAGE}
      export async function run(fixture: any) {
        const { fetchFn, transcoder } = await regionalPage(fixture);
        const renderer = new THREE.WebGLRenderer({ antialias: false });
        renderer.setSize(32, 32);
        renderer.debug.checkShaderErrors = true;
        renderer.debug.onShaderError = (gl, p, v, f) => { throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || '')); };
        const scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
        cam.position.set(0, 3, 4); cam.lookAt(0, 0, 0);
        // Regional UV.x stores shore distance in 1/64 m units, independent of optical depth.
        const shore = (g: THREE.BufferGeometry, meters: number) => {
          const uv = g.getAttribute('uv');
          for (let i = 0; i < uv.count; i++) uv.setXY(i, meters * 64, 0);
        };
        const geo = new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2);
        shore(geo, 2.5);
        geo.setAttribute('_sky_edge', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 4).fill(1), 4));
        const mesh = new THREE.Mesh(geo);
        const mat = createAshfoxWaterMaterial(new Set([mesh]));
        mesh.material = mat; scene.add(mesh);
        const rt = new THREE.WebGLRenderTarget(32, 32, { type: THREE.FloatType });
        const readCenter = (s = scene, c = cam) => {
          renderer.setRenderTarget(rt); renderer.render(s, c);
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
        mat.uniforms.uIsUnderwater.value = 1;
        const snell = [-1, -5].flatMap(y => {
          cam.position.set(0, y, 3); cam.lookAt(0, 0, 0);
          return [0, 1].map(x => {
            mat.uniforms.uSkyColor.value.setRGB(x, x, x);
            mat.uniforms.uHorizonColor.value.setRGB(x, x, x);
            return readCenter();
          });
        });
        mat.uniforms.uIsUnderwater.value = 0;
        mat.uniforms.uSkyColor.value.set(0.047, 0.177, 0.543);
        mat.uniforms.uHorizonColor.value.set(0.624, 0.776, 0.93);
        cam.position.set(0, 0.65, 3.5); cam.lookAt(0, 0, -1.5);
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
        // Real world update/still/before-render sequence gates external SSR without scene depth.
        const ssrTex = new THREE.DataTexture(new Uint8Array([255, 40, 20, 255]), 1, 1);
        ssrTex.needsUpdate = true;
        const wScene = new THREE.Scene(), rig = new THREE.Group(), wCam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
        wCam.position.set(60, 4.85, 3.5); wCam.lookAt(60, 4, -1.5); rig.add(wCam); wScene.add(rig);
        const runtime = createAshfoxRuntime({ scene: wScene, renderer, camera: wCam, fetchFn });
        const world = await runtime.loadWorld('current.json', { quality: 'high', transcoder, enableAtmosphere: false });
        await world.streamAround(wCam);
        // Measure the water pass alone. A foreground draw can mask both the cut and the reflection.
        wCam.layers.set(ASHFOX_WATER_COMPOSITE_LAYER);
        const waterOf = (root: THREE.Object3D) => {
          const found = new Set<any>();
          root.traverse((o: any) => { if (o.material?.uniforms?.uReflTemporalValid) found.add(o.material.uniforms); });
          if (!found.size) throw new Error('no world water');
          return [...found];
        };
        const waters = waterOf(world.root), wu = waters[0];
        const setWater = (name: string, value: unknown) => {
          for (const u of waters) { if (u[name].value?.copy) u[name].value.copy(value); else u[name].value = value; }
        };
        const runHooks = (s = wScene, c = wCam) => { for (const h of s.userData.__ashfoxBeforeRender ?? []) h(renderer, s, c); };
        for (const u of waters) u.uSunColor.value.set(0, 0, 0);
        const worldValid: number[] = [];
        world.updateStill(wCam, 1); runHooks(); worldValid.push(wu.uReflTemporalValid.value);
        for (const u of waters) applyWaterSsrHandoff(u, null);
        const ssrFallback = readCenter(wScene, wCam);
        const context = renderer.getContext(), visible: THREE.Mesh[] = [];
        world.root.traverseVisible((o: any) => {
          if (o.material?.uniforms?.uReflTemporalValid && o.layers.test(wCam.layers)) visible.push(o);
        });
        const ray = new THREE.Raycaster();
        ray.layers.set(ASHFOX_WATER_COMPOSITE_LAYER);
        ray.setFromCamera(new THREE.Vector2(1 / 32, 1 / 32), wCam);
        const waterState = JSON.stringify({
          shown: world.shownTiles().length, visibleComposite: visible.length,
          waterY: ray.intersectObjects(visible, false)[0]?.point.y ?? null,
          glError: context.getError(), contextLost: context.isContextLost(),
          linking: renderer.info.programs?.filter(p => !p.isReady()).length,
        });
        for (const u of waters) applyWaterSsrHandoff(u, ssrTex);
        const ssrCut = readCenter(wScene, wCam);
        runHooks(); worldValid.push(wu.uReflTemporalValid.value);
        const ssrCut2 = readCenter(wScene, wCam);
        world.update(0.016, wCam); runHooks(); worldValid.push(wu.uReflTemporalValid.value);
        world.update(0.016, wCam); world.update(0.016, wCam); runHooks(); worldValid.push(wu.uReflTemporalValid.value);
        const ssrSettled = readCenter(wScene, wCam);
        rig.position.x = 30; world.update(0.016, wCam); runHooks(); worldValid.push(wu.uReflTemporalValid.value);
        rig.position.x = 0;
        const depthTex = new THREE.DataTexture(new Float32Array([0.5, 0, 0, 1]), 1, 1, THREE.RGBAFormat, THREE.FloatType); depthTex.needsUpdate = true;
        world.updateStill(wCam, 1); runHooks();
        setWater('uResolution', new THREE.Vector2(32, 32));
        setWater('uHasSceneDepth', 1); setWater('uSceneDepthMap', depthTex); setWater('uSceneColorMap', ssrTex);
        setWater('uSceneProjection', wCam.projectionMatrix); setWater('uSceneProjectionInverse', wCam.projectionMatrixInverse);
        for (const u of waters) applyWaterSsrHandoff(u, null);
        const ssrDepth = readCenter(wScene, wCam);
        // Change only opaque colour on each side of a known water plane.
        cam.position.set(0, 3, 4); cam.lookAt(0, 0, 0);
        const u = mat.uniforms;
        u.uHasSceneDepth.value = 1; u.uSceneDepthMap.value = depthTex;
        u.uResolution.value.set(32, 32);
        u.uSceneProjection.value.copy(cam.projectionMatrix); u.uSceneProjectionInverse.value.copy(cam.projectionMatrixInverse);
        const foreground = [0.5, 0.984].flatMap(z => {
          depthTex.image.data[0] = z; depthTex.needsUpdate = true;
          return [ssrTex, depthTex].map(tex => { u.uSceneColorMap.value = tex; return readCenter(); });
        });
        // A red wall crosses the reflected ray at the waterline, just above it and clear of it.
        cam.position.set(0, 0.65, 3.5); cam.lookAt(0, 0, -1.5);
        u.uBodyMotion.value[0].z = 0; u.uSceneColorMap.value = ssrTex;
        const contact = [5.58, 6.22, 7.15].map(distance => {
          depthTex.image.data[0] = new THREE.Vector3(0, 0, -distance).applyMatrix4(cam.projectionMatrix).z * 0.5 + 0.5;
          depthTex.needsUpdate = true;
          applyWaterSsrHandoff(u, null); const miss = readCenter();
          applyWaterSsrHandoff(u, depthTex); const hit = readCenter();
          applyWaterSsrHandoff(u, ssrTex);
          if (readCenter().some((v, i) => v !== hit[i])) throw Error('Depth trace changed with history');
          return Math.abs(hit[1] - miss[1]);
        });
        applyWaterSsrHandoff(u, null);
        u.uHasSceneDepth.value = 0;
        // Clear -> overcast -> clear stale env-map validity and standalone temporal progression.
        const envTex = new THREE.DataTexture(new Uint8Array([40, 90, 240, 255]), 1, 1);
        envTex.mapping = THREE.EquirectangularReflectionMapping; envTex.needsUpdate = true;
        const root = new THREE.Group(), sScene = new THREE.Scene(), sRig = new THREE.Group(), sCam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
        sCam.position.set(0, 3, 4); sCam.lookAt(0, 0, 0); sRig.add(sCam); sScene.add(sRig);
        const m2 = new THREE.Mesh(geo.clone(), new THREE.MeshStandardMaterial({ name: 'world_water', envMap: envTex }));
        root.add(m2); sScene.add(root);
        const mounted = mountWater(root);
        mounted.update(0, { envMap: envTex, cloudCoverage: 0.1, rainIntensity: 0, daylight: 1 });
        const vClear1 = m2.material.uniforms.uEnvMapValidity.value;
        mounted.update(0, { cloudCoverage: 0.95, rainIntensity: 0.7, daylight: 1 });
        const vOvercast = m2.material.uniforms.uEnvMapValidity.value;
        mounted.update(0, { cloudCoverage: 0.1, rainIntensity: 0, daylight: 1 });
        const vClear2 = m2.material.uniforms.uEnvMapValidity.value;
        const soloValid: number[] = [];
        mounted.prepareCamera(sScene, sCam); runHooks(sScene, sCam); soloValid.push(m2.material.uniforms.uReflTemporalValid.value);
        mounted.update(0.016); mounted.prepareCamera(sScene, sCam); runHooks(sScene, sCam); soloValid.push(m2.material.uniforms.uReflTemporalValid.value);
        mounted.update(0.016); mounted.prepareCamera(sScene, sCam); mounted.update(0.016); mounted.prepareCamera(sScene, sCam); soloValid.push(m2.material.uniforms.uReflTemporalValid.value);
        sRig.position.x = 30; mounted.prepareCamera(sScene, sCam); soloValid.push(m2.material.uniforms.uReflTemporalValid.value);
        // Aerial release: ashfall -> null -> old mutation -> new producer, miss+glint parity & streamed body.
        const mkAer = (b: number[], d: number) => ({ uAerialHorizonBase: { value: new THREE.Vector3(...b) }, uAerialHorizonRayleigh: { value: new THREE.Vector3(6.6, 5.4, 3.7) }, uAerialHorizonMie: { value: new THREE.Vector3(2, 1, 1) }, uAerialUpperRayleigh: { value: new THREE.Vector3(4.2, 4.7, 4.2) }, uAerialSunDir: { value: new THREE.Vector3(0.3, 0.35, -0.8).normalize() }, uAerialFogDensity: { value: d }, uAerialHeightFalloff: { value: 0.04 }, uAerialRefY: { value: 2 }, uAerialMistAltitude: { value: 5 }, uAerialMistDensity: { value: 0.02 }, uCameraSubterraneanFactor: { value: 0.3 }, uAshfoxUnderwater: { value: 0.2 }, uAshfoxUnderwaterDensity: { value: 0.1 }, uAshfoxUnderwaterTint: { value: new THREE.Vector3(0.8, 0.1, 0.1) } });
        const snapAer = (u: any) => Object.fromEntries(Object.keys(prodA).map((k) => [k, u[k].value.isVector3 ? u[k].value.toArray() : u[k].value]));
        const rCam = new THREE.PerspectiveCamera(50, 1, 0.1, 100); rCam.position.set(0, 0.85, 3.5); rCam.lookAt(0, 0, -1.5);
        const mkWater = (g = geo.clone()) => { const r = new THREE.Group(), s = new THREE.Scene(), m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ name: 'world_water' })); r.add(m); s.add(r); return { r, s, m, ctl: mountWater(r) }; };
        const baseEnv = { sunDir: new THREE.Vector3(0, 0.168, -0.986).normalize(), sunColor: new THREE.Color(3.2, 2.8, 2.2), skyColor: new THREE.Color(0.047, 0.177, 0.543), horizonColor: new THREE.Color(0.624, 0.776, 0.93), cloudCoverage: 0, rainIntensity: 0, wetness: 0.4, daylight: 1, envMap: null };
        const prodA = mkAer([0.299, 0.288, 0.287], 0.0035), prodB = mkAer([0.6, 0.15, 0.1], 0.01), envTex2 = envTex.clone();
        envTex2.needsUpdate = true;
        const ctrlW = mkWater(), relW = mkWater();
        ctrlW.ctl.update(0.032, baseEnv); const ctrlPx = readCenter(ctrlW.s, rCam), ctrlAer = snapAer(ctrlW.m.material.uniforms);
        relW.ctl.update(0, { ...baseEnv, envMap: envTex, aerial: prodA }); relW.ctl.prepareCamera(relW.s, rCam);
        relW.ctl.update(0.016); relW.ctl.prepareCamera(relW.s, rCam); relW.ctl.update(0.016); relW.ctl.prepareCamera(relW.s, rCam);
        const liveA = (prodA.uAerialHorizonBase.value.set(0.32, 0.3, 0.29), prodA.uAerialFogDensity.value = 0.0042, relW.m.material.uniforms.uAerialHorizonBase.value.toArray());
        relW.ctl.update(0, { aerial: prodA }); const liveAScalar = relW.m.material.uniforms.uAerialFogDensity.value;
        const prodABefore = prodA.uAerialHorizonBase.value.toArray();
        relW.ctl.update(0, { aerial: null });
        const envValidAfterNull = relW.m.material.uniforms.uEnvMapValidity.value, hasEnvAfterNull = relW.m.material.uniforms.uHasEnvMap.value, tempValidAfterNull = relW.m.material.uniforms.uReflTemporalValid.value;
        relW.ctl.update(0, { envMap: null });
        const nullPx = readCenter(relW.s, rCam), nullAer = snapAer(relW.m.material.uniforms), wetKept = relW.m.material.uniforms.uWetness.value, skyKept = relW.m.material.uniforms.uSkyColor.value.toArray();
        const prodAAfter = prodA.uAerialHorizonBase.value.toArray();
        const relM2 = new THREE.Mesh(geo.clone(), new THREE.MeshStandardMaterial({ name: 'world_water' })); relM2.position.x = 20; relW.r.add(relM2); relW.ctl.prepareCamera(relW.s, rCam);
        const streamAer = snapAer(relM2.material.uniforms);
        prodA.uAerialHorizonBase.value.set(5, 5, 5); prodA.uAerialFogDensity.value = 0.5;
        const afterOldMut = snapAer(relW.m.material.uniforms), afterOldMut2 = snapAer(relM2.material.uniforms), afterOldMutPx = readCenter(relW.s, rCam);
        relW.ctl.update(0, { aerial: prodB }); prodB.uAerialHorizonBase.value.set(0.7, 0.2, 0.1);
        relW.ctl.update(0, { envMap: envTex });
        const swapSame = mkAer(prodB.uAerialHorizonBase.value.toArray(), prodB.uAerialFogDensity.value);
        relW.ctl.update(0, { aerial: swapSame }); const idSwapValid = relW.m.material.uniforms.uEnvMapValidity.value;
        relW.ctl.update(0, { rainIntensity: 0, wetness: 0.4 }); const idSwapWetValid = relW.m.material.uniforms.uEnvMapValidity.value;
        relW.ctl.update(0, { envMap: envTex2 }); const idSwapNewMapValid = relW.m.material.uniforms.uEnvMapValidity.value;
        const aer = { ctrlPx, nullPx, afterOldMutPx, ctrlAer, nullAer, streamAer, afterOldMut, afterOldMut2, prodABefore, prodAAfter, liveA, liveAScalar, wetKept, skyKept, envValidAfterNull, hasEnvAfterNull, tempValidAfterNull, liveB1: relW.m.material.uniforms.uAerialHorizonBase.value.x, liveB2: relM2.material.uniforms.uAerialHorizonBase.value.x, idSwap: [idSwapValid, idSwapWetValid, idSwapNewMapValid] };
        // Cloud optical density & contrast: forced reflection miss, shallow bed, partial updates, stale env, streamed replay.
        const readMean = (s: THREE.Scene, c: THREE.Camera) => {
          renderer.setRenderTarget(rt); renderer.render(s, c);
          const buf = new Float32Array(4096); renderer.readRenderTargetPixels(rt, 0, 0, 32, 32, buf);
          const sum = [0, 0, 0]; for (let i = 0; i < 4096; i += 4) { sum[0] += buf[i]; sum[1] += buf[i + 1]; sum[2] += buf[i + 2]; }
          return [sum[0] / 1024, sum[1] / 1024, sum[2] / 1024];
        };
        const bedGeo = geo.clone(); bedGeo.setAttribute('_water_depth', new THREE.BufferAttribute(new Float32Array(bedGeo.attributes.position.count).fill(8), 1));
        // Sunlit contact foam needs a current. A still lake has no white rim.
        bedGeo.setAttribute('uv1', new THREE.Float32BufferAttribute([0.5, 0, 0.5, 0, 0.5, 0, 0.5, 0], 2));
        shore(bedGeo, 0);
        const cwR = new THREE.Group(), cwS = new THREE.Scene(), cwM = new THREE.Mesh(bedGeo, new THREE.MeshStandardMaterial({ name: 'world_water' }));
        cwR.add(cwM); cwS.add(cwR); const cw = mountWater(cwR);
        const skyCam = new THREE.PerspectiveCamera(50, 1, 0.1, 100); skyCam.position.set(0, 0.65, 3.5); skyCam.lookAt(0, 0, -1.5);
        const bedCam = new THREE.PerspectiveCamera(50, 1, 0.1, 100); bedCam.position.set(0, 4.5, 0.4); bedCam.lookAt(0, 0, 0);
        const clearAer = mkAer([0, 0, 0], 0); clearAer.uAerialMistDensity.value = 0;
        const ashAer = mkAer([0.299, 0.288, 0.287], 0.0035);
        const p: number[][] = [];
        const step = (e: Record<string, unknown>) => { cw.update(0, e); p.push(readMean(cwS, skyCam), readMean(cwS, bedCam)); };
        step({ sunDir: new THREE.Vector3(0.3, 0.85, -0.4).normalize(), sunColor: new THREE.Color(2.4, 2.2, 1.9), skyColor: new THREE.Color(0.05, 0.22, 0.62), horizonColor: new THREE.Color(0.62, 0.78, 0.94), cloudCoverage: 0, cloudDensity: 1, cloudContrast: 1, rainIntensity: 0, wetness: 0, daylight: 1, envMap: null, aerial: clearAer });
        step({ cloudCoverage: 0.9, cloudDensity: 0 });
        const cu = [cwM.material.uniforms.uCloudCoverage.value, cwM.material.uniforms.uCloudDensity.value, cwM.material.uniforms.uCloudContrast.value];
        step({ cloudDensity: 1 });
        step({ cloudCoverage: 0.6, cloudContrast: 0 });
        step({ cloudContrast: 3 });
        step({ cloudCoverage: 0.9, cloudDensity: 0, cloudContrast: 1, aerial: ashAer });
        const v: number[] = [];
        for (const e of [{ aerial: clearAer, cloudCoverage: 0.9, cloudDensity: 0, envMap: envTex }, { cloudDensity: 1 }, { cloudCoverage: 0.6, cloudDensity: 1, cloudContrast: 0, envMap: envTex2 }, { cloudContrast: 4 }]) { cw.update(0, e); v.push(cwM.material.uniforms.uEnvMapValidity.value); }
        const addBody = () => { const m = new THREE.Mesh(bedGeo, new THREE.MeshStandardMaterial({ name: 'world_water' })); cwR.add(m); cw.prepareCamera(cwS, bedCam); return [m.material.uniforms.uCloudCoverage.value, m.material.uniforms.uCloudDensity.value, m.material.uniforms.uCloudContrast.value]; };
        const s2 = addBody(); cw.update(0, { cloudDensity: 0, cloudContrast: 0 }); const s3 = addBody();
        const cloudOpt = { p, u: cu, v, s: [s2, s3] };
        const cfTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); cfTex.needsUpdate = true;
        const cfTex2 = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1); cfTex2.needsUpdate = true;
        const cfSun = new THREE.Vector3(0, 0.168, -0.986).normalize();
        const cfHit = cfSun.clone().multiplyScalar(160 / cfSun.y);
        const cfWin = new THREE.Vector4(cfHit.x, cfHit.z, 0.05, 160);
        const cfEnv = { sunDir: cfSun, sunColor: new THREE.Color(3.2, 2.8, 2.2), skyColor: new THREE.Color(0.05, 0.22, 0.62), horizonColor: new THREE.Color(0.62, 0.78, 0.94), cloudCoverage: 0.4, cloudDensity: 0.5, cloudContrast: 1, cloudAltitude: 160, rainIntensity: 0.2, wetness: 0.4, daylight: 1, envMap: null, aerial: clearAer };
        const cfCtrl = mkWater(bedGeo); cfCtrl.ctl.update(0, cfEnv); const cfNoPx = readMean(cfCtrl.s, rCam);
        const cfW = mkWater(bedGeo);
        let cfCalls = 0; const cfReader = () => { cfCalls++; return { cloudFieldTex: cfTex, cloudFieldWindow: cfWin, cloudFieldReady: 1 }; };
        cfW.ctl.update(0, { ...cfEnv, cloudFieldTex: cfTex, cloudFieldWindow: cfWin, cloudFieldReady: 1, readCloudEnv: cfReader });
        const cfLivePx = readMean(cfW.s, rCam), cfBefore = cfCalls;
        const snapCf = (m: THREE.Mesh) => { const u = (m.material as THREE.ShaderMaterial).uniforms; return [u.uCloudFieldTex.value === cfTex ? 'A' : u.uCloudFieldTex.value === cfTex2 ? 'B' : u.uCloudFieldTex.value, u.uCloudFieldReady.value, u.uCloudFieldWindow.value.z]; };
        cfW.ctl.update(0, { cloudFieldTex: null, readCloudEnv: null }); cfW.ctl.update(0, { rainIntensity: 0.2, wetness: 0.4 });
        const cfLate = new THREE.Mesh(bedGeo, new THREE.MeshStandardMaterial({ name: 'world_water' })); cfLate.position.x = 20; cfW.r.add(cfLate); cfW.ctl.prepareCamera(cfW.s, bedCam);
        const cfDetState = [snapCf(cfW.m), snapCf(cfLate)], cfDetPx = readMean(cfW.s, rCam);
        cfW.ctl.update(0, { cloudFieldReady: 1 }); const cfResurrect = snapCf(cfW.m);
        cfW.ctl.update(0, { cloudFieldTex: cfTex, cloudFieldWindow: cfWin, cloudFieldReady: 1 }); cfW.ctl.update(0, { wetness: 0.6 }); const cfRestored = snapCf(cfW.m);
        cfW.ctl.update(0, { cloudFieldTex: cfTex2, cloudFieldWindow: cfWin }); const cfReplaced = snapCf(cfW.m);
        const cloudDetach = { states: [cfDetState, cfResurrect, cfRestored, cfReplaced], px: [cfNoPx, cfDetPx, cfLivePx], glErr: renderer.getContext().getError(), calls: cfCalls - cfBefore };
        cfW.ctl.dispose(); cfCtrl.ctl.dispose(); cfTex.dispose(); cfTex2.dispose();
        cw.dispose(); bedGeo.dispose(); envTex2.dispose();
        ctrlW.ctl.dispose(); relW.ctl.dispose(); ctrlW.m.geometry.dispose(); relW.m.geometry.dispose(); relM2.geometry.dispose();
        mounted.dispose(); world.dispose(); runtime.dispose(); m2.geometry.dispose(); depthTex.dispose(); envTex.dispose(); ssrTex.dispose();
        const pScene = new THREE.Scene(), pRig = new THREE.Group(), pCam = new THREE.PerspectiveCamera(50, 1, 0.1, 100), dCam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
        pRig.add(pCam); pScene.add(pRig);
        const pRt = createAshfoxRuntime({ scene: pScene, renderer, camera: pCam, fetchFn });
        const pWorld = await pRt.loadWorld('current.json', { quality: 'high', transcoder, enableAtmosphere: false });
        await pWorld.streamAround([48, 30, 60]);
        const meta = pWorld.root.userData.worldMeta;
        const noon = meta.worldState.timeStages.find((s: any) => s.stage === pWorld.activeTimeStage);
        meta.worldState = { ...meta.worldState, weatherPresets: [{ preset: 'fog', windSpeed: 0, fogMultiplier: 4, precipKind: 'none', climates: ['temperate'] }] };
        // A point in a cellar, by the public height query.
        const cellar = (() => {
          for (let x = -96; x < 96; x += 1) for (let z = -96; z < 96; z += 1) {
            const span = pWorld.sampleVerticalSpanAt(x + 0.5, z + 0.5, -100);
            if (span?.subterranean) return new THREE.Vector3(x + 0.5, (span.floorY + span.ceilingY) / 2, z + 0.5);
          }
          throw new Error('no cellar');
        })();
        const open = new THREE.Vector3(48, 30, 60);
        // The eye takes the clarity of the body it is in: a spot of each body with no other near.
        const spots: [number, THREE.Vector3][] = [], near = new Map<string, Set<number>>();
        const cellOf = (v: THREE.Vector3, dx = 0, dz = 0) => (Math.floor(v.x / 8) + dx) + ',' + (Math.floor(v.z / 8) + dz);
        pWorld.root.updateWorldMatrix(true, true);
        pWorld.root.traverseVisible((o: any) => {
          if (!o.material?.uniforms?.uReflTemporalValid) return;
          const at = o.geometry.getAttribute('position'), id = o.geometry.getAttribute('uv1');
          for (let i = 0; i < at.count; i += 1) {
            const v = new THREE.Vector3().fromBufferAttribute(at, i).applyMatrix4(o.matrixWorld), body = Math.round(id.getY(i) * 255);
            spots.push([body, v]); near.set(cellOf(v), (near.get(cellOf(v)) ?? new Set()).add(body));
          }
        });
        const alone = ([body, v]: [number, THREE.Vector3]) => [-1, 0, 1].every((dx) => [-1, 0, 1].every((dz) => [...(near.get(cellOf(v, dx, dz)) ?? [])].every((b) => b === body)));
        const under = [...new Set(spots.map((s) => s[0]))].flatMap((body) => {
          const spot = spots.find((s) => s[0] === body && alone(s));
          if (!spot) return [];
          dCam.position.copy(spot[1]).y -= 1; pWorld.update(0.016, dCam);
          return [[body, pScene.fog!.density.toFixed(5), (0.075 - meta.water[body].underwaterClarity * 0.045).toFixed(5)]];
        });
        dCam.position.copy(open); pWorld.update(0.016, dCam);
        // Read anew each time: which water stands follows the eye.
        const snap = () => [Number((pScene.fog!.density / noon.fogDensity).toFixed(4)), Number(waterOf(pWorld.root)[0].uCameraSubterraneanFactor.value.toFixed(4))];
        const rigAt = (target: THREE.Vector3) => { pRig.position.copy(target); pRig.rotation.y = Math.PI / 2; pCam.position.set(10, 0, 0); pRig.position.z += 10; };
        pCam.position.set(0, 0, 0); pRig.position.copy(open);
        pWorld.setWeather('fog'); const poseWeather = Number((pScene.fog!.density / noon.fogDensity).toFixed(4));
        // Looking elsewhere let the cellar's ground go, so it is streamed again.
        await pWorld.streamAround(cellar.toArray());
        // What the public query says of the cellar's sky is what the water is told. The producer keeps
        // some sky in any cellar, so the fog is asked for over it, under the roof.
        const span = pWorld.sampleVerticalSpanAt(cellar.x, cellar.z, cellar.y)!;
        const underground = Number((1 - span.skyAccess).toFixed(4)), roofed = cellar.clone().setY(span.ceilingY + 1.5);
        rigAt(roofed); pWorld.update(0.016, pCam); const poseParentIn = snap();
        dCam.position.copy(roofed); pWorld.update(0.016, dCam); const poseDirectIn = snap();
        pWorld.updateStill(pCam, 1); const poseStillIn = snap();
        dCam.position.copy(cellar); pWorld.update(0.016, dCam); const poseCellar = snap();
        rigAt(open); pWorld.update(0.016, pCam); const poseParentOut = snap();
        pWorld.updateStill(pCam, 1); const poseStillOut = snap();
        pWorld.dispose(); pRt.dispose();
        const gl = renderer.getContext();
        const errs: number[] = [];
        const pxNull = (x = 16, y = 16) => { const b = new Uint8Array(4); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, b); return Array.from(b); };
        const oScene = new THREE.Scene(), oCam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
        oCam.position.set(0, 0.85, 3.5); oCam.lookAt(0, 0, -1.5);
        const oGeo = geo.clone(); oGeo.setAttribute('_water_depth', new THREE.BufferAttribute(new Float32Array(oGeo.attributes.position.count).fill(8), 1));
        shore(oGeo, 0.125);
        const oMesh = new THREE.Mesh(oGeo), oVariants = new Map<string, THREE.ShaderMaterial>();
        oMesh.material = waterMaterialForGeometry(mat, oVariants, oMesh, false); oScene.add(oMesh);
        mat.uniforms.uSunDir.value.set(0, 0.168, -0.986).normalize(); mat.uniforms.uSunColor.value.set(3.2, 2.8, 2.2); mat.uniforms.uCloudCoverage.value = 0;
        renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1;
        const linAces = readCenter(oScene, oCam); errs.push(gl.getError());
        renderer.toneMapping = THREE.NoToneMapping;
        const linNone = readCenter(oScene, oCam); errs.push(gl.getError());
        renderer.setRenderTarget(null); renderer.render(oScene, oCam); errs.push(gl.getError());
        const directNone = pxNull(8, 16);
        renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.render(oScene, oCam); errs.push(gl.getError());
        const directAces = pxNull(8, 16);
        const bed = new THREE.Mesh(new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x00ff00, toneMapped: false }));
        bed.position.y = -0.2;
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.6, 2, 0.6), new THREE.MeshBasicMaterial({ color: 0xff0000, toneMapped: false }));
        post.position.set(0, 0.3, 1.5); oScene.add(bed, post);
        renderer.render(oScene, oCam); errs.push(gl.getError());
        const occWater = pxNull(6, 16), occPost = pxNull(16, 16);
        oMesh.material = waterMaterialForGeometry(mat, oVariants, oMesh, true);
        renderer.render(oScene, oCam); errs.push(gl.getError());
        const linked = (renderer.info.programs ?? []).every((pr: any) => Boolean(pr.program && gl.getProgramParameter(pr.program, gl.LINK_STATUS)));
        const glsl3Out = { linAces, linNone, directAces, directNone, occWater, occPost, errs, linked };
        bed.geometry.dispose(); (bed.material as THREE.Material).dispose(); post.geometry.dispose(); (post.material as THREE.Material).dispose();
        for (const v of oVariants.values()) v.dispose(); oGeo.dispose();
        rt.dispose(); mat.dispose(); geo.dispose(); renderer.dispose();
        return { underground, poseCellar, day, night, clearMiss, ash, ashReplay, glint, waterState, ssrFallback, ssrCut, ssrCut2, ssrSettled, ssrDepth, foreground, snell, contact, worldValid, soloValid, envValid: [vClear1, vOvercast, vClear2], poseWeather, poseParentIn, poseDirectIn, poseStillIn, poseParentOut, poseStillOut, under, aer, cloudOpt, cloudDetach, glsl3Out };
      }
    `,
      await regionalFixture(),
    );
    const luma = (p: number[]) => 0.2126 * p[0]! + 0.7152 * p[1]! + 0.0722 * p[2]!;
    assert.ok(luma(pixels.day) > luma(pixels.night) * 2 && luma(pixels.day) > 0.05);
    assert.deepEqual(pixels.ash, pixels.ashReplay, 'equal-input replay determinism');
    assert.ok(
      pixels.ash[2]! / pixels.ash[0]! < (pixels.clearMiss[2]! / pixels.clearMiss[0]!) * 0.92 &&
        pixels.ash[2]! <= pixels.ash[0]! * 1.05,
      `ashfall miss not blue: ash=${pixels.ash} clear=${pixels.clearMiss}`,
    );
    assert.ok(luma(pixels.glint) > 1.18, `HDR solar glint exceeds legacy cap: ${pixels.glint}`);
    assert.deepEqual(pixels.worldValid, [0, 0, 0.35, 1, 0], `world valid: ${pixels.worldValid}`);
    assert.deepEqual(pixels.soloValid, [0, 0.35, 1, 0], `solo valid: ${pixels.soloValid}`);
    assert.deepEqual(pixels.ssrCut, pixels.ssrFallback, 'cut frame matches env fallback');
    assert.deepEqual(pixels.ssrCut2, pixels.ssrFallback, 'repeated draw matches env fallback');
    assert.ok(
      pixels.ssrSettled[0]! > pixels.ssrCut[0]! + 0.05,
      `temporal SSR gated on cut: cut=${pixels.ssrCut} settled=${pixels.ssrSettled} state=${pixels.waterState}`,
    );
    const [foot, partial, clear] = pixels.contact;
    assert.ok(
      foot! < partial! && partial! < clear!,
      `reflection fades at contact: ${pixels.contact}`,
    );
    const [tirA, tirB, skyA, skyB] = pixels.snell;
    assert.deepEqual(tirA, tirB, 'sky cannot enter a totally reflected ray');
    assert.notDeepEqual(skyA, skyB, 'sky enters the Snell window');
    const [frontA, frontB, bedA, bedB] = pixels.foreground;
    assert.deepEqual(frontA, frontB, 'foreground colour cannot refract');
    assert.notDeepEqual(bedA, bedB, 'a visible bed does transmit colour');
    assert.ok(pixels.ssrDepth.every(Number.isFinite), 'current-depth path renders finite pixels');
    assert.ok(
      pixels.envValid[0] > 0.9 && pixels.envValid[1] < 0.2 && pixels.envValid[2] > 0.9,
      `env validity clear->overcast->clear: ${pixels.envValid}`,
    );
    assert.ok(pixels.underground > 0.5, `a cellar is mostly without sky: ${pixels.underground}`);
    assert.deepEqual(pixels.poseCellar, [4, pixels.underground], 'the camera in a cellar');
    const inPose = [1, 0];
    const outPose = [4, 0];
    assert.equal(pixels.poseWeather, 4, 'standalone setWeather uses world camera pose');
    assert.deepEqual(pixels.poseDirectIn, inPose, 'direct camera under a roof');
    assert.deepEqual(pixels.poseParentIn, inPose, 'rotated parent live update under a roof');
    assert.deepEqual(pixels.poseStillIn, inPose, 'rotated parent still update under a roof');
    assert.deepEqual(pixels.poseParentOut, outPose, 'parent-only move live out into the open');
    assert.deepEqual(pixels.poseStillOut, outPose, 'parent-only move still out in the open');
    assert.ok(new Set(pixels.under.map((u) => u[2])).size >= 2, `two clarities: ${pixels.under}`);
    for (const [body, fog, own] of pixels.under) assert.equal(fog, own, `under body ${body}`);
    const a = pixels.aer as Record<string, unknown>;
    assert.deepEqual(a.liveA, [0.32, 0.3, 0.29], 'live vector update while attached');
    assert.equal(a.liveAScalar, 0.0042, 'scalar update synced while attached');
    assert.deepEqual(a.prodAAfter, a.prodABefore, 'old producer vector not mutated');
    assert.equal(a.tempValidAfterNull, 0, 'temporal validity reset on aerial transition');
    assert.ok(
      (a.envValidAfterNull as number) < 0.2 && a.hasEnvAfterNull === 1,
      'stale envMap invalidated while kept',
    );
    assert.equal(a.wetKept, 0.4, 'omitted wetness preserved');
    assert.deepEqual(
      (a.skyKept as number[]).map((v) => +v.toFixed(3)),
      [0.047, 0.177, 0.543],
      'omitted sky color preserved',
    );
    assert.deepEqual(a.nullAer, a.ctrlAer, 'null restores fresh aerial uniforms');
    assert.deepEqual(a.streamAer, a.ctrlAer, 'newly streamed water matches fresh aerial uniforms');
    assert.deepEqual(
      a.afterOldMut,
      a.ctrlAer,
      'old producer mutation isolated from the standing water',
    );
    assert.deepEqual(
      a.afterOldMut2,
      a.ctrlAer,
      'old producer mutation isolated from the streamed water',
    );
    assert.deepEqual(a.nullPx, a.ctrlPx, 'miss and HDR glint match fresh disabled control');
    assert.deepEqual(
      a.afterOldMutPx,
      a.ctrlPx,
      'rendered water unaffected by old producer mutation',
    );
    assert.ok(
      Math.abs((a.liveB1 as number) - 0.7) < 1e-6 && Math.abs((a.liveB2 as number) - 0.7) < 1e-6,
      'new producer live updates restored',
    );
    assert.deepEqual(a.idSwap, [0, 0, 1], 'identical producer swap invalidates until new envMap');
    const { p: cp, u: cu, v: cv, s: cs } = pixels.cloudOpt;
    const br = (x: number[]) => x[2]! / x[0]!;
    assert.deepEqual([cp[2], cp[3], cu], [cp[0], cp[1], [0.9, 0, 1]], 'dry zero-density = clear');
    assert.ok(
      luma(cp[4]!) < luma(cp[2]!) - 0.05 && br(cp[4]!) > br(cp[2]!),
      `dense sky shadow cools water: ${JSON.stringify(cp)}`,
    );
    assert.ok(luma(cp[5]!) < luma(cp[3]!) - 0.01, 'dense bed');
    assert.ok(luma(cp[8]!) < luma(cp[6]!) && luma(cp[9]!) < luma(cp[7]!), 'contrast');
    // With nearFade = 0 at 4.5 m, bedCam tests neutral ashfall reflection desaturation (no near cave fog).
    assert.ok(br(cp[10]!) < br(cp[2]!) * 0.9 && br(cp[11]!) < br(cp[3]!) * 0.95, 'ashfall');
    assert.ok(cv[0]! > 0.9 && cv[1]! < 0.2 && cv[2]! > 0.9 && cv[3]! < 0.6, `stale env: ${cv}`);
    assert.deepEqual(
      cs,
      [
        [0.6, 1, 4],
        [0.6, 0, 0],
      ],
      'streamed replay & explicit zero',
    );
    const cd = pixels.cloudDetach;
    assert.deepEqual(
      cd.states,
      [
        [
          [null, 0, 0],
          [null, 0, 0],
        ],
        [null, 0, 0],
        ['A', 1, 0.05],
        ['B', 0, 0.05],
      ],
      'cloud field detach, no-resurrect, restore & replace',
    );
    assert.equal(cd.calls, 0, 'removed cloud reader silent');
    assert.equal(cd.glErr, 0, 'cloud field GL errors');
    assert.deepEqual(cd.px[1], cd.px[0], 'detached matches fresh no-field control');
    assert.ok(
      luma(cd.px[2]!) < luma(cd.px[0]!) - 0.015,
      `live field distinct: ${cd.px[2]} vs ${cd.px[0]}`,
    );
    const g3 = pixels.glsl3Out;
    assert.equal(g3.linked, true, 'all water programs linked');
    assert.ok(
      g3.errs.every((e) => e === 0),
      `GL errors in GLSL3 output paths: ${g3.errs}`,
    );
    assert.deepEqual(g3.linAces, g3.linNone, 'linear target skips tone and color-space conversion');
    assert.ok(g3.directAces[0]! + g3.directAces[1]! + g3.directAces[2]! > 0, 'direct ACES draws');
    assert.ok(
      g3.directAces.some((v, i) => i < 3 && Math.abs(v - g3.directNone[i]!) > 3),
      `direct ACES applies tone mapping: aces=${g3.directAces} none=${g3.directNone}`,
    );
    assert.ok(
      g3.occPost[0]! > 200 && g3.occPost[1]! < 30,
      `foreground post occludes: ${g3.occPost}`,
    );
    assert.ok(
      g3.occWater[1]! > g3.occWater[0]! && g3.occWater[2]! > 20,
      `water blends over bed: ${g3.occWater}`,
    );
    const waterFrag = readRepo(
      'packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl',
    );
    assert.ok(
      waterFrag.includes('// @ashfox:hook waterReflectionMiss') &&
        waterFrag.includes('ashfoxWaterReflectionMiss(vWorldPos, R, sampleEnvReflection(R))'),
      'water reflection miss composition hook exposed',
    );
    assert.ok(
      !/\bsunPath\b/.test(waterFrag) &&
        !waterFrag.includes('softShoulderCap(col,') &&
        !waterFrag.includes('mix(0.06, 1.0,'),
      'legacy painted sunPath, premature water shoulder cap and 0.06 occluded leak deleted',
    );
    console.log('sdkwateroptics: real WebGL2 water optics, motion & render verified');
  })(),
);
