import assert from 'node:assert/strict';
import { WEATHER_TUNING } from '../../../../packages/library/sdk/spec/ambient';
import { WORLD_ATMO_TUNING } from '../../../../packages/library/sdk/spec/atmo';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import {
  computeStageEmissiveGain,
  computeWorldSunParams,
  evalPhysicalSkyHorizonBasis,
  resolveWorldAtmoStage,
} from '../../../../packages/library/sdk/three/core/worldAtmoMath';
import { emitCrownClusterMesh } from '../../src/compiler/structure/tree/crownMesh';
import { WORLD_SKY_FRAGMENT_GLSL } from '../../src/exports/worldSdk';
import { emitGlslCore, gf, gv, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

// 1. Pure data: crown cluster continuous uv1 across seams, tuning freeze, sun/emissive stage math.
{
  const cluster = emitCrownClusterMesh(
    [
      {
        center: [4, 15, 4],
        extent: [2.5, 2.0, 2.5],
        orientation: [0, 0, 0, 1],
        species: 'oak_leaves',
        treeId: 101,
        lobeIndex: 0,
        baseY: 10,
        density: 0.85,
        droopM: 0,
      },
      {
        center: [0, 15, 11],
        extent: [2.2, 1.8, 2.2],
        orientation: [0, 0, 0, 1],
        species: 'oak_leaves',
        treeId: 102,
        lobeIndex: 0,
        baseY: 10,
        density: 0.85,
        droopM: 0,
      },
      {
        center: [10.5, 10.2, 10.5],
        extent: [1.2, 1.2, 1.2],
        orientation: [0, 0, 0, 1],
        species: 'oak_leaves',
        treeId: 103,
        lobeIndex: 0,
        baseY: 10.5,
        density: 0.85,
        droopM: 0,
      },
    ],
    {
      lod: 0,
      colorChannels: 4,
      resolveSpecies: () => ({
        rect: [0, 0, 0.25, 0.25],
        meanLinearRgb: [0.09, 0.24, 0.04],
      }),
    },
  )!;
  assert.ok(cluster && cluster.indices.length > 0);
  let [checkedSeam4, checkedBoundary0, checkedRoot] = [0, 0, 0];
  for (let i = 0; i < cluster.positions.length; i += 3) {
    const [px, py, pz] = [
      cluster.positions[i]!,
      cluster.positions[i + 1]!,
      cluster.positions[i + 2]!,
    ];
    const [nx, ny, nz] = [cluster.normals[i]!, cluster.normals[i + 1]!, cluster.normals[i + 2]!];
    assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 1e-4);
    const [u, v] = [cluster.uv1[(i / 3) * 2]!, cluster.uv1[(i / 3) * 2 + 1]!];
    assert.equal(u, Math.floor(u), 'no quantized grid phase in uv1.x');
    if (Math.abs(px - 4) <= 2.6 && Math.abs(pz - 4) <= 2.6) checkedSeam4 += 1;
    if (Math.abs(px) <= 2.5 && Math.abs(pz - 11) <= 2.5) checkedBoundary0 += 1;
    if (py <= 10.5 && px > 8 && pz > 8) {
      assert.deepEqual([u, v], [0, 0], 'root-level crown vertex anchored');
      checkedRoot += 1;
    }
  }
  assert.ok(checkedSeam4 >= 8 && checkedBoundary0 >= 8 && checkedRoot >= 4);

  assert.ok(Object.isFrozen(WORLD_ATMO_TUNING) && Object.isFrozen(WEATHER_TUNING));
  const worldState = {
    defaultStage: 'noon',
    timeStages: [
      {
        stage: 'dawn',
        sunElevationDeg: 10,
        sunAzimuthDeg: 90,
        skyColor: '#5678a8',
        horizonColor: '#f0b892',
        fogColor: '#e8b694',
        fogDensity: 0.0014,
        ambientRgb: [0.85, 0.78, 0.74] as const,
      },
      {
        stage: 'noon',
        sunElevationDeg: 52,
        sunAzimuthDeg: 210,
        skyColor: '#4880ca',
        horizonColor: '#cfe4f7',
        fogColor: '#cfe4f7',
        fogDensity: 0.0012,
        ambientRgb: [0.88, 0.91, 0.96] as const,
      },
      {
        stage: 'golden_hour',
        sunElevationDeg: 8,
        sunAzimuthDeg: 265,
        skyColor: '#3d4c7a',
        horizonColor: '#f59c5b',
        fogColor: '#ea9458',
        fogDensity: 0.0016,
        ambientRgb: [0.92, 0.74, 0.58] as const,
      },
      {
        stage: 'night',
        sunElevationDeg: -22,
        sunAzimuthDeg: 20,
        skyColor: '#0e1628',
        horizonColor: '#1b263d',
        fogColor: '#182236',
        fogDensity: 0.0015,
        ambientRgb: [0.3, 0.36, 0.52] as const,
      },
    ],
  };
  const sunNoon = computeWorldSunParams(
    resolveWorldAtmoStage(worldState, 'noon', WORLD_ATMO_TUNING),
  );
  const sunDusk = computeWorldSunParams(
    resolveWorldAtmoStage(worldState, 'golden_hour', WORLD_ATMO_TUNING),
  );
  const sunNight = computeWorldSunParams(
    resolveWorldAtmoStage(worldState, 'night', WORLD_ATMO_TUNING),
  );
  assert.ok(
    sunNoon.sunIntensity > sunDusk.sunIntensity && sunDusk.sunIntensity > sunNight.sunIntensity,
  );
  assert.ok(sunNoon.hemiIntensity > sunNight.hemiIntensity && sunNight.hemiIntensity > 0);
  const hexRgb = (hex: string) => [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
  const [duskRgb, nightRgb] = [hexRgb(sunDusk.sunHex), hexRgb(sunNight.sunHex)];
  assert.ok(duskRgb[0]! > duskRgb[2]! && nightRgb[2]! > nightRgb[0]!);
  assert.equal(computeStageEmissiveGain('noon'), 0);
  assert.equal(computeStageEmissiveGain('dawn'), WORLD_ATMO_TUNING.emissiveDawnGain);
  assert.equal(computeStageEmissiveGain('golden_hour'), WORLD_ATMO_TUNING.emissiveGoldenHourGain);
  assert.equal(computeStageEmissiveGain('night'), 1);
  for (const tier of ['mobile', 'balanced', 'high', 'ultra'] as readonly LookQualityTier[]) {
    assert.ok(LOOK_QUALITY_TIERS[tier].weatherParticlesMax > 0);
  }
}

// 2. Real Chrome WebGL2 execution of shipped aerial, sky, and flora GLSL kernels.
const runAerialFloraWebgl = async (): Promise<void> => {
  type V3 = readonly [number, number, number];
  const st = (
    name: string,
    z: V3,
    h: V3,
    sunDir: V3,
    sunCol: V3,
    mie: number,
    alp: number,
    density: number,
    falloff: number,
    refY: number,
    mist: readonly [number, number],
  ) => ({ name, z, h, sunDir, sunCol, mie, alp, density, falloff, refY, mist });

  const stages = [
    st(
      'noon',
      [0.06, 0.21, 0.56],
      [0.62, 0.78, 0.93],
      [0.35, 0.78, 0.52],
      [1, 0.96, 0.88],
      0.34,
      0.25,
      0.0012,
      0.01,
      0,
      [0, 0],
    ),
    st(
      'dusk',
      [0.08, 0.12, 0.26],
      [0.95, 0.55, 0.28],
      [0.94, 0.14, 0.31],
      [1, 0.62, 0.32],
      0.5,
      0.6,
      0.0018,
      0.014,
      12,
      [8, 0.002],
    ),
    st(
      'night',
      [0.006, 0.01, 0.025],
      [0.018, 0.03, 0.084],
      [-0.86, 0.225, -0.46],
      [0.45, 0.52, 0.78],
      0.2,
      0.1,
      0.0028,
      0.014,
      0,
      [12, 0.00048],
    ),
    st(
      'night_deep',
      [0.006, 0.01, 0.025],
      [0.018, 0.03, 0.084],
      [-0.42, -0.26, -0.87],
      [0.08, 0.1, 0.16],
      0.2,
      0.1,
      0.0028,
      0.014,
      0,
      [6, 0.003],
    ),
    st(
      'rain',
      [0.14, 0.18, 0.24],
      [0.35, 0.4, 0.48],
      [0.35, 0.62, 0.7],
      [0.65, 0.68, 0.72],
      0.85,
      0.05,
      0.0042,
      0.016,
      0,
      [10, 0.004],
    ),
  ];

  const aerialExprs: string[] = [];
  const horizonPairs: { name: string; fogIdx: number; skyIdx: number }[] = [];
  for (const s of stages) {
    const sl = Math.hypot(...s.sunDir);
    const sunN: [number, number, number] = [s.sunDir[0] / sl, s.sunDir[1] / sl, s.sunDir[2] / sl];
    const b = evalPhysicalSkyHorizonBasis(sunN[1], s.sunCol, s.z, s.h, s.mie, s.alp);
    for (const [camPos, worldPos, skyAccess, camSub] of [
      [[0, 20, 0], [2000, 20, 0], 1, 0],
      [[0, 20, 0], [-2000, 20, 0], 1, 0],
      [[0, 4, 0], [0, 4, 2000], 1, 0],
      [[0, 140, 0], [420, 160, 0], 1, 0],
      [[0, 10, 0], [260, 10, 0], 0.1, 0.8],
    ] as const) {
      const fogIdx = aerialExprs.length;
      aerialExprs.push(
        `ashfoxEvalNativeAerial(${gv(camPos)}, ${gv(worldPos)}, ${gf(s.refY)}, ${gf(s.density)}, ${gf(s.falloff)}, ${gv(s.mist)}, ${b.map(gv).join(', ')}, ${gv(sunN)}, ${gf(skyAccess)}, ${gf(camSub)})`,
      );
      if (skyAccess === 1 && camSub === 0 && worldPos[1] === camPos[1]) {
        const rx = worldPos[0] - camPos[0];
        const rz = worldPos[2] - camPos[2];
        const rl = Math.hypot(rx, rz);
        const skyIdx = aerialExprs.length;
        aerialExprs.push(
          `vec4(ashfoxEvalPhysicalSky(${gv([rx / rl, 0, rz / rl])}, ${gv(sunN)}, ${gv(s.sunCol)}, ${gv(s.z)}, ${gv(s.h)}, ${gf(s.mie)}, ${gf(s.alp)}), 1.0)`,
        );
        horizonPairs.push({ name: s.name, fogIdx, skyIdx });
      }
    }
  }
  // Height falloff, valley mist, warm vs cool Mie probes.
  const bW = evalPhysicalSkyHorizonBasis(
    0.14,
    [1, 0.5, 0.2],
    [0.1, 0.15, 0.3],
    [0.8, 0.6, 0.4],
    0.5,
    0.4,
  );
  const bC = evalPhysicalSkyHorizonBasis(
    0.14,
    [0.15, 0.25, 0.9],
    [0.1, 0.15, 0.3],
    [0.8, 0.6, 0.4],
    0.5,
    0.4,
  );
  const extraStart = aerialExprs.length;
  for (const [camY, mist, b] of [
    [2, [0, 0], bW],
    [140, [0, 0], bW],
    [2, [12, 0.003], bW],
    [2, [0, 0], bC],
  ] as const) {
    aerialExprs.push(
      `ashfoxEvalNativeAerial(vec3(0.0, ${gf(camY)}, 0.0), vec3(450.0, ${gf(camY)}, 0.0), 0.0, 0.0015, 0.02, ${gv(mist)}, ${b.map(gv).join(', ')}, vec3(0.99, 0.14, 0.0), 1.0, 0.0)`,
    );
  }

  // Flora fade, bounded sway, root anchor, fade collapse, and 4m seam continuity probes.
  const floraExprs: string[] = [];
  const fadeDists = [60, 95, 112.5, 130, 180] as const;
  for (const d of fadeDists) floraExprs.push(`vec4(ashfoxFloraFade(${gf(d)}), 0.0, 0.0, 1.0)`);
  const windCases: {
    uv1: readonly [number, number];
    amp: number;
    time: number;
    fade: number;
  }[] = [];
  for (const windSpeed of [0, 1.0, 6.0]) {
    const amp = Math.min(WEATHER_TUNING.floraMaxAmp, WEATHER_TUNING.floraGroundAmp * windSpeed);
    for (const [uv1, time, fade] of [
      [[80.371, 0], 4.2, 1],
      [[80.371, 1.0], 11.7, 1],
      [[192.615, 1.0], 23.1, 0],
    ] as const) {
      windCases.push({ uv1, amp, time, fade });
      floraExprs.push(
        `vec4(ashfoxFloraWindDisp(${gv(uv1)}, vec2(17.25, -23.75), ${gf(time)}, ${gf(amp)}, ${gf(WEATHER_TUNING.floraGroundFreq)}, ${gf(fade)}), 1.0)`,
      );
    }
  }
  const seamStart = floraExprs.length;
  const seams = [0, 4, 8, 64, 1 / 0.055, 1 / 0.083];
  for (const seam of seams) {
    floraExprs.push(
      `vec4(ashfoxFloraWindDisp(vec2(512.0, 0.28), vec2(${gf(seam - 1e-3)}, 7.5), 3.1, 0.045, 1.15, 1.0), 1.0)`,
    );
    floraExprs.push(
      `vec4(ashfoxFloraWindDisp(vec2(512.0, 0.28), vec2(${gf(seam + 1e-3)}, 7.5), 3.1, 0.045, 1.15, 1.0), 1.0)`,
    );
  }

  const skyAerialGlsl = `${WORLD_SKY_FRAGMENT_GLSL.slice(WORLD_SKY_FRAGMENT_GLSL.indexOf('// @ashfox:generated-start noise'), WORLD_SKY_FRAGMENT_GLSL.indexOf('\nvoid main()'))}\n${emitGlslCore('aerial')}`;
  const [aerialRows, floraRows] = await runWebgl2Probes([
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
  ]);

  for (const row of aerialRows!) assert.ok(row[3] >= 0 && row[3] <= 1.0001);
  for (const { name, fogIdx, skyIdx } of horizonPairs) {
    const fog = aerialRows![fogIdx]!;
    const sky = aerialRows![skyIdx]!;
    assert.ok(fog[3] >= 0 && fog[3] <= 0.9601, `${name} fog alpha bounded`);
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(fog[c]! - sky[c]!) < 0.05, `${name} ch${c}: ${fog[c]} vs ${sky[c]}`);
    }
  }
  const [lowFog, highFog, mistFog, coolFog] = [
    aerialRows![extraStart]!,
    aerialRows![extraStart + 1]!,
    aerialRows![extraStart + 2]!,
    aerialRows![extraStart + 3]!,
  ];
  assert.ok(highFog[3] < lowFog[3] && mistFog[3] > lowFog[3]);
  assert.ok(lowFog[0] - lowFog[2] > coolFog[0] - coolFog[2]);

  // Physical sky zenith/horizon tint, monotonicity, night floor, tiered clouds (0..3) & height fog optical depth on real WebGL2.
  const sunDir = (elDeg: number, azDeg = 210): V3 => {
    const el = (elDeg * Math.PI) / 180;
    const az = (azDeg * Math.PI) / 180;
    return [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)];
  };
  const lum = (r: readonly number[]) => r[0]! * 0.2126 + r[1]! * 0.7152 + r[2]! * 0.0722;
  const skyExprs: string[] = [
    `vec4(ashfoxEvalPhysicalSky(vec3(0.0,1.0,0.0), ${gv(sunDir(55))}, vec3(1.0,0.96,0.9), vec3(0.065,0.216,0.584), vec3(0.624,0.776,0.929), 0.25, 0.35), 1.0)`,
    `vec4(ashfoxEvalPhysicalSky(normalize(vec3(-0.5,0.04,-0.866)), ${gv(sunDir(55))}, vec3(1.0,0.96,0.9), vec3(0.065,0.216,0.584), vec3(0.624,0.776,0.929), 0.25, 0.35), 1.0)`,
    `vec4(ashfoxEvalPhysicalSky(vec3(0.0,1.0,0.0), ${gv(sunDir(2, 235))}, vec3(1.0,0.96,0.9), vec3(0.065,0.107,0.262), vec3(1.0,0.539,0.216), 0.35, 0.65), 1.0)`,
    `vec4(ashfoxEvalPhysicalSky(normalize(vec3(-0.819,0.04,-0.574)), ${gv(sunDir(2, 235))}, vec3(1.0,0.96,0.9), vec3(0.065,0.107,0.262), vec3(1.0,0.539,0.216), 0.35, 0.65), 1.0)`,
    ...[-14, 0, 25, 70].map(
      (el) =>
        `vec4(ashfoxEvalPhysicalSky(vec3(0.0,1.0,0.0), ${gv(sunDir(el))}, vec3(1.0,0.96,0.9), vec3(0.02,0.03,0.05), vec3(0.02,0.03,0.05), 0.25, 0.35), 1.0)`,
    ),
    `ashfoxEvalCloudLayers(2, vec3(0.0,-0.1,1.0), ${gv(sunDir(40))}, vec3(1.0,0.95,0.88), vec3(0.6,0.72,0.85), vec3(0.18,0.38,0.72), 0.6, 220.0, 10.0)`,
    `ashfoxEvalCloudLayers(0, vec3(0.0,0.5,0.86), ${gv(sunDir(40))}, vec3(1.0,0.95,0.88), vec3(0.6,0.72,0.85), vec3(0.18,0.38,0.72), 0.6, 220.0, 10.0)`,
    ...[1, 2, 3].map(
      (l) =>
        `ashfoxEvalCloudLayers(${l}, normalize(vec3(0.35,0.55,0.75)), ${gv(sunDir(40))}, vec3(1.0,0.95,0.88), vec3(0.6,0.72,0.85), vec3(0.18,0.38,0.72), 0.65, 220.0, 12.0)`,
    ),
    `vec4(ashfoxHeightFogOpticalDepth(0.0,10.0,10.0,0.0,0.002,0.015), ashfoxHeightFogOpticalDepth(100.0,10.0,10.0,0.0,0.002,0.015), ashfoxHeightFogOpticalDepth(200.0,-20.0,40.0,0.0,0.002,0.01), ashfoxHeightFogOpticalDepth(200.0,40.0,-20.0,0.0,0.002,0.01))`,
    `ashfoxEvalAerialFog(120.0, 2.0, 2.0, 0.0, 0.002, 0.015, 0.0, 0.0, vec3(0.45,0.58,0.75), 1.0, 0.0)`,
    `ashfoxEvalAerialFog(120.0, 2.0, 2.0, 0.0, 0.002, 0.015, 0.0, 0.0, vec3(0.45,0.58,0.75), 0.0, 1.0)`,
  ];
  const [skyRows] = await runWebgl2Probes([
    {
      label: 'sky-phase5',
      glsl: skyAerialGlsl,
      main: probeSwitch(skyExprs),
      count: skyExprs.length,
    },
  ]);
  const [
    zNoon,
    hNoon,
    zLow,
    hLow,
    mNight,
    mHor,
    mMid,
    mHigh,
    cBelow,
    cZero,
    c1,
    c2,
    c3,
    fogOd,
    dryAir,
    caveAir,
  ] = skyRows!;
  assert.ok(zNoon![2]! / zNoon![0]! > hNoon![2]! / hNoon![0]!, 'zenith bluer than horizon at noon');
  assert.ok(hLow![0]! / hLow![2]! > zLow![0]! / zLow![2]!, 'horizon redder than zenith at low sun');
  assert.ok(lum(mNight!) >= 0.03 && lum(mNight!) <= 0.12, `night sky lum ${lum(mNight!)}`);
  assert.ok(lum(mHigh!) >= lum(mMid!) && lum(mMid!) >= lum(mHor!) && lum(mHor!) >= lum(mNight!));
  assert.deepEqual([...cBelow!], [0, 0, 0, 0]);
  assert.deepEqual([...cZero!], [0, 0, 0, 0]);
  assert.ok(c1![3]! >= 0 && c2![3]! >= c1![3]! && c3![3]! >= c2![3]! && c3![3]! > 0);
  assert.equal(fogOd![0], 0);
  assert.ok(Math.abs(fogOd![1]! - 0.2 * Math.exp(-0.15)) < 1e-4);
  assert.ok(Math.abs(fogOd![2]! - fogOd![3]!) < 1e-5, 'height fog optical depth symmetric');
  assert.ok(lum(caveAir!) < lum(dryAir!) * 0.2, 'cave aerial fog attenuated');

  const expectedFades = [1, 1, 0.5, 0, 0];
  fadeDists.forEach((d, i) => {
    assert.ok(Math.abs(floraRows![i]![0] - expectedFades[i]!) < 1e-5, `fade at ${d}m`);
  });
  windCases.forEach(({ uv1, fade }, i) => {
    const disp = floraRows![fadeDists.length + i]!;
    if (uv1[1] === 0) {
      assert.deepEqual([disp[0], disp[1], disp[2]], [0, 0, 0], 'root vertex anchored');
    } else {
      const bladeH = Math.max(0.15, Math.floor(uv1[0]) * 0.015625);
      const horiz = Math.hypot(disp[0], disp[2]);
      assert.ok(horiz <= 0.34 * bladeH * uv1[1] * fade + 1e-4, 'horizontal sway bounded');
      if (fade === 0)
        assert.ok(Math.abs(disp[1] + bladeH * uv1[1]) < 1e-4, 'fade=0 collapses blade');
    }
  });
  seams.forEach((seam, i) => {
    const a = floraRows![seamStart + i * 2]!;
    const b = floraRows![seamStart + i * 2 + 1]!;
    const jump = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    assert.ok(jump < 1e-3, `wind continuity jump ${jump} at x=${seam}`);
  });
  console.log('sdkaerialwind: pure stage/crown + real WebGL2 aerial/sky/flora verified');
};

registerTest(runAerialFloraWebgl());
