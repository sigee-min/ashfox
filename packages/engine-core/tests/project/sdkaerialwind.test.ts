import assert from 'node:assert/strict';
import { WEATHER_TUNING } from '../../../../packages/library/sdk/spec/ambient';
import { evalAerialFog } from '../../../../packages/library/sdk/spec/lookAtmosphere';
import {
  blendRainMistInto,
  evalPhysicalSkyHorizonBasis,
  SKY_SAMPLES,
} from '../../../../packages/library/sdk/three/core/worldAtmoMath';
import { WORLD_SKY_FRAGMENT_GLSL } from '../../src/exports/worldSdk';
import { emitGlslCore, gf, gv, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

// Real Chrome WebGL2 execution of shipped aerial, sky, clouds, and flora GLSL kernels.
registerTest(
  (async () => {
    type V3 = readonly [number, number, number];
    const stages = [
      {
        name: 'noon',
        z: [0.06, 0.21, 0.56] as V3,
        h: [0.62, 0.78, 0.93] as V3,
        sunDir: [0.35, 0.78, 0.52] as V3,
        sunCol: [1, 0.96, 0.88] as V3,
        mie: 0.34,
        alp: 0.25,
        density: 0.0012,
        falloff: 0.01,
        refY: 0,
        mist: [0, 0] as const,
      },
      {
        name: 'dusk',
        z: [0.08, 0.12, 0.26] as V3,
        h: [0.95, 0.55, 0.28] as V3,
        sunDir: [0.94, 0.14, 0.31] as V3,
        sunCol: [1, 0.62, 0.32] as V3,
        mie: 0.5,
        alp: 0.6,
        density: 0.0018,
        falloff: 0.014,
        refY: 12,
        mist: [8, 0.002] as const,
      },
      {
        name: 'night',
        z: [0.006, 0.01, 0.025] as V3,
        h: [0.018, 0.03, 0.084] as V3,
        sunDir: [-0.86, 0.225, -0.46] as V3,
        sunCol: [0.45, 0.52, 0.78] as V3,
        mie: 0.2,
        alp: 0.1,
        density: 0.0028,
        falloff: 0.014,
        refY: 0,
        mist: [12, 0.00048] as const,
      },
      {
        name: 'rain',
        z: [0.14, 0.18, 0.24] as V3,
        h: [0.35, 0.4, 0.48] as V3,
        sunDir: [0.35, 0.62, 0.7] as V3,
        sunCol: [0.65, 0.68, 0.72] as V3,
        mie: 0.85,
        alp: 0.05,
        density: 0.0042,
        falloff: 0.016,
        refY: 0,
        mist: [10, 0.004] as const,
      },
    ];

    const aerialExprs: string[] = [];
    const horizonPairs: { name: string; fogIdx: number; skyIdx: number }[] = [];
    for (const s of stages) {
      const sl = Math.hypot(...s.sunDir);
      const sunN: [number, number, number] = [s.sunDir[0] / sl, s.sunDir[1] / sl, s.sunDir[2] / sl];
      const b = evalPhysicalSkyHorizonBasis(sunN[1], s.sunCol, s.z, s.h, s.mie, s.alp);
      const fogIdx = aerialExprs.length;
      aerialExprs.push(
        `ashfoxEvalNativeAerial(vec3(0.0,20.0,0.0), vec3(2000.0,20.0,0.0), ${gf(s.refY)}, ${gf(s.density)}, ${gf(s.falloff)}, ${gv(s.mist)}, ${b.map(gv).join(', ')}, ${gv(sunN)}, 1.0, 0.0)`,
      );
      const skyIdx = aerialExprs.length;
      aerialExprs.push(
        `vec4(ashfoxEvalPhysicalSky(vec3(1.0,0.0,0.0), ${gv(sunN)}, ${gv(s.sunCol)}, ${gv(s.z)}, ${gv(s.h)}, ${gf(s.mie)}, ${gf(s.alp)}, ${SKY_SAMPLES.view}, ${SKY_SAMPLES.sun}), 1.0)`,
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
      `ashfoxEvalAerialFog(120.0, 2.0, 2.0, 0.0, 0.002, 0.015, 0.0, 0.0, vec3(0.45,0.58,0.75), 1.0, 0.0)`,
      `ashfoxEvalAerialFog(120.0, 2.0, 2.0, 0.0, 0.002, 0.015, 0.0, 0.0, vec3(0.45,0.58,0.75), 0.0, 1.0)`,
    ];
    const clearDists = [0, 39.99, 40, 40.01, 100, 256, 1000] as const;
    const oracleRays = [
      [2, 2],
      [2, 50],
      [60, 2],
    ] as const;
    const oracleBase = skyExprs.length;
    for (const [cy, wy] of oracleRays) {
      for (const d of clearDists) {
        skyExprs.push(
          `ashfoxEvalAerialFog(${gf(d)}, ${gf(cy)}, ${gf(wy)}, 0.0, 0.0024, 0.01, 11.0, 0.00036, vec3(0.4,0.5,0.7), 1.0, 0.0)`,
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
        const res = fog[c]! - (sky[c]! - s.sunCol[c]! * alpGl[c]! * alpEnv * alpDelta);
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
    assert.ok(lum(caveAir!) < lum(dryAir!) * 0.2);
    oracleRays.forEach(([cy, wy], ri) => {
      clearDists.forEach((d, di) => {
        const g = skyRows![oracleBase + ri * clearDists.length + di]!;
        const ref = evalAerialFog(d, cy, wy, 0, 0.0024, 0.01, 11, 0.00036, [0.4, 0.5, 0.7], 1, 0);
        const ok =
          Math.abs(g[3]! - ref.alpha) <= 1e-4 &&
          ref.inScatter.every((v, c) => Math.abs(g[c]! - v) <= 1e-4);
        assert.ok(ok, `d=${d} y=${cy}->${wy} g=${g} ref=${ref.alpha}`);
        if (d <= 40) assert.deepEqual([...g], [0, 0, 0, 0], `clear near air d=${d}`);
      });
    });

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
    const mist = (mix: number, minLuma: number, rgb: V3, tinted = true, day = 1) => {
      const t = { x: rgb[0], y: rgb[1], z: rgb[2] };
      return (blendRainMistInto(t, mix, minLuma, tinted, day), [t.x, t.y, t.z] as const);
    };
    const [dim, bright, chr] = [
      [0.04, 0.04, 0.04],
      [0.6, 0.6, 0.6],
      [0.1, 0.3, 0.5],
    ] as const satisfies readonly V3[];
    for (const [off, mix] of [
      [0.006, 0.48],
      [0.005, 0.42],
    ] as const) {
      for (const rgb of [dim, bright]) {
        for (const edge of [0.05, 0.1]) {
          const d = (edge - off) / 0.56;
          for (const [d0, d1] of [
            [d - 1e-7, d + 1e-7],
            [d + 1e-7, d - 1e-7],
          ] as const) {
            const a = mist(mix, off + 0.56 * d0, rgb, true, d0);
            const b = mist(mix, off + 0.56 * d1, rgb, true, d1);
            for (let c = 0; c < 3; c++)
              assert.ok(Math.abs(a[c]! - b[c]!) < 1e-4, `step ${off}/${edge}/${rgb[0]}/${c}`);
          }
        }
      }
      assert.deepEqual(mist(0, off + 0.56, chr), chr);
      for (const [ml, rgb, want, tinted, day] of [
        [off, [0.001, 0.001, 0.001], off, true, 0],
        [off, bright, 0.6, true, 0],
        [off + 0.56, dim, off + 0.56, true, 1],
        [off + 0.56, bright, 0.6, true, 1],
        [0, dim, 0.04, false, 0],
        [off + 0.56, dim, off + 0.56, false, 1],
      ] as const) {
        const out = mist(mix, ml, rgb, tinted, day);
        for (let c = 0; c < 3; c++)
          assert.ok(Math.abs(out[c]! - (rgb[c] + (want - rgb[c]) * mix)) < 1e-9, `end ${ml}`);
      }
      const out = mist(mix, off + 0.56, chr);
      assert.ok(Math.abs(out[2] - out[0] - 0.4 * (1 - mix)) < 1e-9);
    }
    console.log('sdkaerialwind: real WebGL2 aerial/sky/flora verified');
  })(),
);
