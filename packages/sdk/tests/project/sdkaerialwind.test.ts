import assert from 'node:assert/strict';
import { WEATHER_TUNING } from '../../../library/sdk/spec/ambient';
import { SKY_SAMPLES } from '../../../library/sdk/three/core/worldAtmo';
import {
  emitGlslCore,
  gf,
  gv,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
} from '../../../engine-core/tests/support/chromeHarness';
import { registerTest } from '../../../engine-core/tests/support/pending';
import {
  baseAtmosphere,
  GOLDEN,
  NIGHT,
  NOON,
  UNREAD,
  WORLD_SKY_FRAGMENT_GLSL,
} from '../support/worldatmo';

// Real Chrome WebGL2 execution of shipped aerial, sky, clouds, and flora GLSL kernels.
registerTest(
  (async () => {
    type V3 = readonly [number, number, number];
    // Sky inputs and fog vectors as the product sets them; air density is the row's own.
    const air = [
      { name: 'noon', stage: NOON, density: 0.0012, falloff: 0.01, refY: 0, mist: [0, 0] },
      {
        name: 'low',
        stage: { ...GOLDEN, sunElevationDeg: 12 },
        density: 0.0018,
        falloff: 0.014,
        refY: 12,
        mist: [8, 0.002],
      },
      {
        name: 'night',
        stage: NIGHT,
        density: 0.0028,
        falloff: 0.014,
        refY: 0,
        mist: [12, 0.00048],
      },
    ];
    const lit = await runBrowserModule<
      {
        z: V3;
        h: V3;
        sunDir: V3;
        sunCol: V3;
        scale: number;
        exposure: number;
        mie: number;
        alp: number;
        basis: V3[];
      }[]
    >(
      `
      import * as THREE from 'three';
      import { createAshfoxWorldAtmosphere } from './packages/library/sdk/three/adapters/v185';
      ${UNREAD}
      export async function run({timeStages, atmosphere}) {
        const renderer = new THREE.WebGLRenderer(), scene = new THREE.Scene(), root = new THREE.Group();
        // Keep world_sky_lut_bake active for uAerial* fog vectors; no check reads the cubemap, cloud map, or PMREM.
        unreadDraws(renderer)(/^(world_sky|world_sky_bake|CubemapToCubeUV|PMREMGGXConvolution)$/);
        root.userData.worldMeta = { size: 64, atmosphere, worldState: { defaultStage: 'noon', timeStages } };
        const air = createAshfoxWorldAtmosphere(scene, renderer);
        const camera = new THREE.PerspectiveCamera();
        air.attach(root, camera);
        air.setEnabled(true);
        const u = (scene.getObjectByName('ashfoxWorldSky') as any).material.uniforms;
        const out = timeStages.map((stage) => {
          air.setStage(stage);
          renderer.render(scene, camera);
          const a = air.getWaterEnv().aerial!;
          const basis = [a.uAerialHorizonBase, a.uAerialHorizonRayleigh, a.uAerialHorizonMie, a.uAerialUpperRayleigh];
          return {
            z: u.uZenith.value.toArray(), h: u.uHorizon.value.toArray(), sunDir: u.uSunDir.value.toArray(),
            sunCol: u.uSunColor.value.toArray(), scale: u.uSkyScale.value, mie: u.uMieHalo.value, alp: u.uAlpenglow.value,
            exposure: renderer.toneMappingExposure,
            basis: basis.map((v) => v.value.toArray()),
          };
        });
        air.dispose(); renderer.dispose(); renderer.forceContextLoss();
        return out;
      }
    `,
      { timeStages: air.map((row) => row.stage), atmosphere: baseAtmosphere() },
    );
    const stages = air.map((row, i) => ({ ...row, ...lit[i]! }));
    const low = stages[1]!.basis[3]!,
      noon = stages[0]!.basis[3]!;
    assert.ok(
      noon[2]! > noon[0]! && noon[2]! / noon[0]! > low[2]! / low[0]!,
      `upper sky warms as sun falls: ${noon} → ${low}`,
    );

    const aerialExprs: string[] = [];
    const horizonPairs: { name: string; fogIdx: number; skyIdx: number }[] = [];
    for (const s of stages) {
      const fogIdx = aerialExprs.length;
      aerialExprs.push(
        `ashfoxEvalNativeAerial(60.0, vec3(0.0,20.0,0.0), vec3(2000.0,20.0,0.0), ${gf(s.refY)}, ${gf(s.density)}, ${gf(s.falloff)}, ${gv(s.mist)}, ${s.basis.map(gv).join(', ')}, ${gv(s.sunDir)}, 1.0, 0.0)`,
      );
      const skyIdx = aerialExprs.length;
      aerialExprs.push(
        `vec4(ashfoxEvalPhysicalSky(vec3(1.0,0.0,0.0), ${gv(s.sunDir)}, ${gv(s.sunCol)}, ${gv(s.z)}, ${gv(s.h)}, ${gf(s.mie)}, ${gf(s.alp)}, ${SKY_SAMPLES.view}, ${SKY_SAMPLES.sun}), 1.0)`,
      );
      horizonPairs.push({ name: s.name, fogIdx, skyIdx });
    }

    const floraExprs: string[] = [];
    const fadeDists = [60, 112.5, 130] as const;
    for (const d of fadeDists) floraExprs.push(`vec4(ashfoxFloraFade(${gf(d)}), 0.0, 0.0, 1.0)`);
    const amp = Math.min(WEATHER_TUNING.floraMaxAmp, WEATHER_TUNING.floraGroundAmp * 2.0);
    floraExprs.push(
      `vec4(ashfoxFloraWindDisp(vec2(80.371, 0.0), vec2(17.25, -23.75), 4.2, ${gf(amp)}, ${gf(WEATHER_TUNING.floraGroundFreq)}, 1.0), 1.0)`,
      `vec4(ashfoxFloraWindDisp(vec2(192.615, 1.0), vec2(17.25, -23.75), 23.1, ${gf(amp)}, ${gf(WEATHER_TUNING.floraGroundFreq)}, 0.0), 1.0)`,
      `vec4(ashfoxFloraWindDisp(vec2(512.0, 0.28), vec2(3.999, 7.5), 3.1, 0.045, 1.15, 1.0), 1.0)`,
      `vec4(ashfoxFloraWindDisp(vec2(512.0, 0.28), vec2(4.001, 7.5), 3.1, 0.045, 1.15, 1.0), 1.0)`,
    );

    const sunDir = (elDeg: number, azDeg = 210): V3 => {
      const el = (elDeg * Math.PI) / 180;
      const az = (azDeg * Math.PI) / 180;
      return [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)];
    };
    const lum = (r: readonly number[]) => r[0]! * 0.2126 + r[1]! * 0.7152 + r[2]! * 0.0722;
    const skyExprs = [
      `vec4(ashfoxEvalPhysicalSky(vec3(0.0,1.0,0.0), ${gv(sunDir(55))}, vec3(1.0,0.96,0.9), vec3(0.065,0.216,0.584), vec3(0.624,0.776,0.929), 0.25, 0.35, ${SKY_SAMPLES.view}, ${SKY_SAMPLES.sun}), 1.0)`,
      `vec4(ashfoxEvalPhysicalSky(normalize(vec3(-0.5,0.04,-0.866)), ${gv(sunDir(55))}, vec3(1.0,0.96,0.9), vec3(0.065,0.216,0.584), vec3(0.624,0.776,0.929), 0.25, 0.35, ${SKY_SAMPLES.view}, ${SKY_SAMPLES.sun}), 1.0)`,
      `vec4(ashfoxEvalPhysicalSky(vec3(0.0,1.0,0.0), ${gv(sunDir(-14))}, vec3(1.0,0.96,0.9), vec3(0.02,0.03,0.05), vec3(0.02,0.03,0.05), 0.25, 0.35, ${SKY_SAMPLES.view}, ${SKY_SAMPLES.sun}), 1.0)`,
      `ashfoxEvalCloudLayers(0, vec3(0.0,0.5,0.86), ${gv(sunDir(40))}, vec3(1.0,0.95,0.88), vec3(0.6,0.72,0.85), vec3(0.18,0.38,0.72), 0.6, 1.0, 1.0, 220.0, 10.0, 3)`,
      `ashfoxEvalCloudLayers(3, normalize(vec3(0.35,0.55,0.75)), ${gv(sunDir(40))}, vec3(1.0,0.95,0.88), vec3(0.6,0.72,0.85), vec3(0.18,0.38,0.72), 0.65, 1.0, 1.0, 220.0, 12.0, 3)`,
      `ashfoxEvalAerialFog(60.0, 120.0, 2.0, 2.0, 0.0, 0.002, 0.015, 0.0, 0.0, vec3(0.45,0.58,0.75), 1.0, 0.0)`,
      `ashfoxEvalAerialFog(60.0, 120.0, 2.0, 2.0, 0.0, 0.002, 0.015, 0.0, 0.0, vec3(0.45,0.58,0.75), 0.0, 1.0)`,
    ];
    // Reversing 10 m/s for five seconds is offset by a 100 m observer translation.
    const drift = skyExprs.length;
    for (const [x, wind] of [
      [0, 1],
      [100, -1],
      [0, -1],
    ] as const) {
      skyExprs.push(
        `ashfoxEvalCloudVolume(32,4,vec3(${gf(x)},0.0,0.0),normalize(vec3(0.35,0.55,0.75)),${gv(sunDir(40))},vec3(1.0),vec3(0.6,0.72,0.85),vec3(0.18,0.38,0.72),0.65,1.0,1.0,220.0,5.0,vec2(${gf(wind)},0.0),10.0,3)`,
      );
    }
    const clearDists = [0, 59.9, 60, 60.1, 100, 256, 1000] as const;
    const oracleRays = [
      [2, 2],
      [2, 50],
      [60, 2],
    ] as const;
    const oracleBase = skyExprs.length;
    for (const [cy, wy] of oracleRays) {
      for (const d of clearDists) {
        skyExprs.push(
          `ashfoxEvalAerialFog(60.0, ${gf(d)}, ${gf(cy)}, ${gf(wy)}, 0.0, 0.0024, 0.01, 11.0, 0.00036, vec3(0.4,0.5,0.7), 1.0, 0.0)`,
        );
      }
    }

    const skyAerialGlsl = `${WORLD_SKY_FRAGMENT_GLSL.slice(WORLD_SKY_FRAGMENT_GLSL.indexOf('// @ashfox:generated-start noise'), WORLD_SKY_FRAGMENT_GLSL.indexOf('\nvoid main()'))}\n${emitGlslCore('aerial')}`;
    const [aerialRows, floraRows, skyRows, rip] = await runWebgl2Probes([
      {
        label: 'aerial-sky',
        glsl: skyAerialGlsl,
        main: probeSwitch(aerialExprs),
        count: aerialExprs.length,
      },
      {
        label: 'flora-wind',
        glsl: emitGlslCore('flora'),
        main: probeSwitch(floraExprs),
        count: floraExprs.length,
      },
      {
        label: 'sky-phase5',
        glsl: skyAerialGlsl,
        main: probeSwitch(skyExprs),
        count: skyExprs.length,
      },
      {
        label: 'ripple-rate-gate',
        glsl: emitGlslCore('noise', 'wetness', 'weather'),
        main: probeSwitch([
          'vec4(ashfoxWetRippleNormal(vec2(1.2, 3.4), 1.5, 0.8, vec2(9.0, 0.0)), 1.0)',
          'vec4(ashfoxWetRippleNormal(vec2(1.2, 3.4), 1.5, 0.0, vec2(9.0, 1.6)), 1.0)',
          'vec4(ashfoxWetRippleNormal(vec2(1.2, 3.4), 1.5, 0.8, vec2(9.0, 1.6)), 1.0)',
          'vec4(ashfoxWeatherOffset(vec4(0.1, 0.2, 0.3, 0.4), vec3(30.0, 20.0, 30.0), vec3(10.0, 10.0, 10.0), vec3(0.0, -14.0, 0.0), 5.0, 0.0), 1.0)',
          'vec4(ashfoxWetPoolNormal(vec2(1.2, 3.4), 0.25, 0.8, vec2(9.0, 1.6), 0.02), 1.0)',
          'vec4(ashfoxWetPoolNormal(vec2(1.2, 3.4), 0.55, 0.8, vec2(9.0, 1.6), 0.02), 1.0)',
          'vec4(ashfoxWetPoolNormal(vec2(1.2, 3.4), 0.55, 0.8, vec2(9.0, 1.6), 0.5), 1.0)',
          'vec4(length(ashfoxWetPoolNormal(vec2(31.999, 4.0), 0.4, 0.8, vec2(9.0, 1.6), 0.02) - ashfoxWetPoolNormal(vec2(32.001, 4.0), 0.4, 0.8, vec2(9.0, 1.6), 0.02)), 0.0, 0.0, 1.0)',
        ]),
        count: 8,
      },
    ]);

    for (const { name, fogIdx, skyIdx } of horizonPairs) {
      const s = stages.find((st) => st.name === name)!;
      const fog = aerialRows![fogIdx]!;
      const sky = aerialRows![skyIdx]!;
      assert.ok(fog[3] >= 0 && fog[3] <= 0.9601, name);
      // Remove directional sunAlign alpenglow vs isotropic basis mean (0.25) before parity check.
      const sl = Math.hypot(...s.sunDir);
      const sy = s.sunDir[1] / sl;
      const t = Math.max(0, Math.min(1, (sy + 0.08) / 0.12));
      const tHi = Math.max(0, Math.min(1, (0.38 - sy) / 0.28));
      const alpEnv =
        t * t * (3 - 2 * t) * tHi * tHi * (3 - 2 * tHi) * Math.min(1.5, Math.max(0, s.alp));
      const cosT = Math.max(0, s.sunDir[0] / sl);
      const alpDelta = Math.exp(-0.001 * 5.5) * (cosT * cosT - 0.25);
      const alpGl = [0.24, 0.11, 0.03] as const;
      for (let c = 0; c < 3; c++) {
        // The sky and aerial probes return physical radiance. Compare in camera-linear units.
        const horizon = s.scale * (sky[c]! - s.sunCol[c]! * alpGl[c]! * alpEnv * alpDelta);
        const res = (fog[c]! - horizon) * s.exposure;
        assert.ok(Math.abs(res) < 0.05, `${name}[${c}] residual=${res}`);
      }
    }
    const [zNoon, hNoon, mNight, cZero, c3, dryAir, caveAir] = skyRows!;
    assert.ok(zNoon![2]! / zNoon![0]! > hNoon![2]! / hNoon![0]!);
    assert.ok(
      lum(mNight!) > 0.001 &&
        mNight![2]! > mNight![0]! &&
        lum(mNight!) < lum(hNoon!) * 0.15 &&
        lum(mNight!) < lum(zNoon!) * 0.25,
    );
    assert.deepEqual([...cZero!], [0, 0, 0, 0]);
    assert.ok(c3![3]! > 0);
    const [east, translated, west] = skyRows!.slice(drift, oracleBase);
    assert.ok(
      east!.every((v, i) => Math.abs(v - translated![i]!) < 1e-4),
      'cloud advection',
    );
    assert.ok(Math.abs(east![3]! - west![3]!) > 1e-4, 'wind changes cloud opacity');
    assert.ok(lum(caveAir!) < lum(dryAir!) * 0.2);
    // Each layer is uniform up to its reference height and thins exponentially above it.
    const layers = [
      { rho: 0.0024, k: 0.01, top: 0 },
      { rho: 0.00036, k: 0.04, top: 11 }, // k is the mist's floor
    ];
    const fogAlpha = (d: number, cy: number, wy: number, steps: number): number => {
      const ds = (d - 60) / steps;
      let depth = 0;
      for (let i = 0; i < steps; i++) {
        const y = cy + ((wy - cy) * (60 + (i + 0.5) * ds)) / d;
        for (const { rho, k, top } of layers)
          depth += rho * Math.exp(-k * Math.max(y - top, 0)) * ds;
      }
      return 1 - Math.exp(-depth * (1 - 60 / d)); // the onset leaves zero without a kink
    };
    let stepError = 0;
    oracleRays.forEach(([cy, wy], ri) => {
      clearDists.forEach((d, di) => {
        const g = skyRows![oracleBase + ri * clearDists.length + di]!;
        if (d <= 60) return assert.deepEqual([...g], [0, 0, 0, 0], `clear near air d=${d}`);
        const ref = [0.4, 0.5, 0.7, fogAlpha(d, cy, wy, 1024)];
        stepError = Math.max(stepError, Math.abs(ref[3]! - fogAlpha(d, cy, wy, 2048)));
        const ok = ref.every((v, c) => Math.abs(g[c]! - v) <= 1e-4);
        assert.ok(ok, `d=${d} y=${cy}->${wy} g=${g} ref=${ref}`);
      });
    });
    assert.ok(stepError < 1e-6, `fog integral converges across the mist's kink: ${stepError}`);

    assert.deepEqual([floraRows![0]![0], floraRows![1]![0], floraRows![2]![0]], [1, 0.5, 0]);
    assert.deepEqual(floraRows![3]!.slice(0, 3), [0, 0, 0]);
    assert.ok(Math.abs(floraRows![4]![1]! + 192 * 0.015625) < 1e-4);
    assert.ok(
      Math.hypot(
        floraRows![5]![0]! - floraRows![6]![0]!,
        floraRows![5]![1]! - floraRows![6]![1]!,
        floraRows![5]![2]! - floraRows![6]![2]!,
      ) < 1e-3,
    );
    assert.deepEqual([...rip![0]!.slice(0, 3), ...rip![1]!.slice(0, 3)], [0, 1, 0, 0, 1, 0]);
    assert.ok(Math.abs(rip![2]![0]!) + Math.abs(rip![2]![2]!) > 1e-4);
    assert.ok(rip![3]!.slice(0, 3).every((v) => v >= 0 && v < 30));
    assert.ok(
      rip![4]!.slice(0, 3).every(Number.isFinite) &&
        Math.hypot(rip![4]![0]! - rip![5]![0]!, rip![4]![2]! - rip![5]![2]!) > 1e-4,
    );
    assert.deepEqual([...rip![6]!.slice(0, 3)], [0, 1, 0]);
    assert.ok(rip![7]![0]! < 2e-2, `seam delta=${rip![7]![0]}`);
    console.log('sdkaerialwind: real WebGL2 aerial/sky/flora verified');
  })(),
);
