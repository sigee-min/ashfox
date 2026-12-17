import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { WORLD_WATER_TUNING } from '../../../../packages/library/sdk/spec';
import { createAshfoxWaterMaterial } from '../../../../packages/library/sdk/three/adapters/v185';
import { waterPresets } from '../support/defaults';
import { testWorldWater } from '../support/look';
import { evalWaterGerstner, WATER_MOTION_REFERENCE } from '../support/winding';
import {
  emitGlslCore,
  gf,
  gv,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
} from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const near = (a: number, b: number, eps = 1e-4, label = ''): void => {
  assert.ok(Number.isFinite(a) && Math.abs(a - b) <= eps, `${label}: ${a} vs ${b} (eps=${eps})`);
};

// 1. Pure data: water presets SSOT, material uniform overrides, quality-tier octaves, depth unprojection.
const waterLib = testWorldWater('sdkwateroptics.ashfox');
assert.deepEqual(Object.keys(waterLib.presets).sort(), [...waterPresets].sort());
for (const id of ['alpine_stream', 'coastal_shallow', 'deep_ocean', 'temperate_river'] as const) {
  const preset = waterLib.presets[id];
  assert.equal(preset.fresnelMax, WORLD_WATER_TUNING.fresnelMax);
  assert.equal(preset.minSurfaceAlpha, WORLD_WATER_TUNING.minSurfaceAlpha);
  assert.equal(preset.toksvigDistMeters, WORLD_WATER_TUNING.toksvigDistMeters);
  assert.equal(preset.toksvigRoughnessGain, WORLD_WATER_TUNING.toksvigRoughnessGain);
  const [r, g, b] = preset.scatterAlbedo;
  assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 0.05, `${preset.preset} scatter desaturated`);
}
assert.deepEqual(
  WORLD_WATER_TUNING.extinctionPerMeter,
  waterLib.presets.temperate_river.extinctionPerMeter,
);
assert.deepEqual(
  WORLD_WATER_TUNING.marineExtinctionPerMeter,
  waterLib.presets.deep_ocean.extinctionPerMeter,
);

{
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial());
  const defaults = createAshfoxWaterMaterial(new Set([mesh]));
  const rgb = (name: string, mat = defaults) =>
    (mat.uniforms[name]!.value as THREE.Vector3).toArray();
  assert.deepEqual(rgb('uWaterShallowCol'), [...WORLD_WATER_TUNING.shallowScatter]);
  assert.deepEqual(rgb('uWaterDeepCol'), [...WORLD_WATER_TUNING.deepScatter]);
  assert.deepEqual(rgb('uWaterAbsorbCoeff'), [...WORLD_WATER_TUNING.extinctionPerMeter]);
  assert.deepEqual(rgb('uWaterSssTint'), [...WORLD_WATER_TUNING.sssTint]);
  const alpine = {
    id: 'river_0',
    kind: 'stream' as const,
    ...waterLib.presets.alpine_stream,
    godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
    underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
  };
  const overridden = createAshfoxWaterMaterial(new Set([mesh]), undefined, {
    resolved: alpine,
  });
  assert.deepEqual(rgb('uWaterAbsorbCoeff', overridden), [...alpine.extinctionPerMeter]);
  assert.deepEqual(rgb('uWaterShallowCol', overridden), [...alpine.scatterAlbedo]);
  defaults.dispose();
  overridden.dispose();
  for (const [tier, octaves] of [
    ['ultra', 2],
    ['high', 2],
    ['balanced', 1],
    ['mobile', 1],
  ] as [LookQualityTier, 1 | 2][]) {
    assert.equal(LOOK_QUALITY_TIERS[tier].waterCausticOctaves, octaves);
    const mat = createAshfoxWaterMaterial(new Set(), undefined, {
      quality: tier,
    });
    assert.equal(mat.uniforms.uWaterCausticOctaves!.value, octaves);
    mat.dispose();
  }
  mesh.geometry.dispose();
  (mesh.material as THREE.Material).dispose();
}

// Reversed and standard depth unprojection round-trip.
for (const reversed of [true, false]) {
  const view = new THREE.PerspectiveCamera(60, 1, 0.25, 7400);
  view.projectionMatrix.makePerspective(
    -1,
    1,
    1,
    -1,
    view.near,
    view.far,
    view.coordinateSystem,
    reversed,
  );
  view.projectionMatrixInverse.copy(view.projectionMatrix).invert();
  for (const distance of [0.25, 16, 64, 128, 7000]) {
    const z = new THREE.Vector3(0, 0, -distance).applyMatrix4(view.projectionMatrix).z;
    const depth = reversed ? z : z * 0.5 + 0.5;
    const pos = new THREE.Vector3(0, 0, reversed ? depth : depth * 2 - 1).applyMatrix4(
      view.projectionMatrixInverse,
    );
    near(-pos.z / distance, 1, 1e-5, `depth round-trip reversed=${reversed} d=${distance}`);
  }
}

// 2. Real Chrome WebGL2 execution of shipped water GLSL kernels (optics, caustics, foam, GGX, motion).
const runWaterWebglChecks = async (): Promise<void> => {
  const opticsGlsl = emitGlslCore('noise', 'waterOptics', 'waterSurface', 'waterMotion');
  const vertSrc = readRepo('packages/library/sdk/three/adapters/v185/shaders/worldWater.vert.glsl');
  const waveFadeFn = vertSrc.match(/float waveFade\(float meters\)\s*\{[^}]+\}/)![0];

  const norm = (v: readonly number[]) => {
    const l = Math.hypot(...v);
    return v.map((x) => x / l);
  };
  const up = [0, 1, 0];
  const grazing = norm([1, 1e-7, 0]);
  const ggxCases: readonly [string, readonly number[], readonly number[], boolean][] = [
    ['opposing grazing', grazing, grazing.map((x) => -x), false],
    ['exact grazing', [1, 0, 0], [-1, 0, 0], false],
    ['light below', norm([0.3, 1, 0]), norm([0.2, -1, 0]), false],
    ['view below', norm([0.3, -1, 0]), norm([0.2, 1, 0]), false],
    ['zero dirs', [0, 0, 0], [0, 0, 0], false],
    ['grazing light overhead', up, norm([1, 1e-6, 0]), true],
    ['mirror reflection', norm([0.4, 1, 0]), norm([-0.4, 1, 0]), true],
  ];

  // Probe 1: GGX + Beer-Lambert + irradiance + SSS + Fresnel + composite + reflection access + shoulder cap.
  const p1: string[] = [];
  for (const [, v, l] of ggxCases) {
    p1.push(
      `vec4(ashfoxGgxToksvigSpec(${gv(up)}, ${gv(v)}, ${gv(l)}, 0.08, 30.0, vec2(60.0, 0.25)), 0.0, 0.0, 1.0)`,
    );
  }
  const clearExt = waterLib.presets.clear_lake.extinctionPerMeter;
  const oceanExt = waterLib.presets.deep_ocean.extinctionPerMeter;
  const oceanScatter = waterLib.presets.deep_ocean.scatterAlbedo;
  const p1TransStart = p1.length;
  p1.push(`vec4(ashfoxWaterTransmittance(${gv(clearExt)}, 0.0, 0.0), 1.0)`);
  p1.push(`vec4(ashfoxWaterTransmittance(${gv(clearExt)}, 0.5, 0.55), 1.0)`);
  p1.push(`vec4(ashfoxWaterTransmittance(${gv(oceanExt)}, 8.0, 9.0), 1.0)`);
  p1.push(
    `vec4(ashfoxWaterSingleScatter(${gv(oceanScatter)}, vec3(1.0, 0.96, 0.88), vec3(0.45, 0.62, 0.82)), 1.0)`,
  );
  p1.push(
    `vec4(ashfoxBeerLambertBody(vec3(0.9, 0.85, 0.7), ashfoxWaterSingleScatter(${gv(oceanScatter)}, vec3(1.0, 0.96, 0.88), vec3(0.45, 0.62, 0.82)), ashfoxWaterTransmittance(${gv(oceanExt)}, 8.0, 9.0)), 1.0)`,
  );
  p1.push(
    `vec4(ashfoxSunIrradiance(vec3(1.0, 0.96, 0.88), -0.04), ashfoxWaterSss(vec3(0.0, -0.6, 0.8), vec3(0.0, 0.6, -0.8), ashfoxSunIrradiance(vec3(1.0, 0.96, 0.88), -0.04), vec3(0.05, 0.085, 0.075), 1.2).r)`,
  );
  p1.push(
    `vec4(ashfoxSunIrradiance(vec3(1.0, 0.96, 0.88), 0.78), ashfoxWaterSss(vec3(0.0, -0.6, 0.8), vec3(0.0, 0.6, -0.8), ashfoxSunIrradiance(vec3(1.0, 0.96, 0.88), 0.78), vec3(0.05, 0.085, 0.075), 1.2).g)`,
  );
  p1.push(
    `vec4(ashfoxSchlickFresnel(1.0, 0.02, 0.96), ashfoxSchlickFresnel(0.0, 0.02, 0.96), ashfoxWaterSurfaceAlpha(vec3(1.0), 0.0, 0.06), ashfoxWaterSurfaceAlpha(vec3(0.01), 0.0, 0.06))`,
  );
  p1.push(
    `vec4(ashfoxWaterReflectionAccess(0.25), ashfoxWaterReflectionAccess(0.3), ashfoxWaterReflectionAccess(0.35), softShoulderCap(vec3(1.78), 1.78).r)`,
  );
  // Single RGB Beer-Lambert composite parity (scene=1 and scene=0).
  const p1CompStart = p1.length;
  for (const f of [0.02, 0.4, 0.96]) {
    p1.push(
      `vec4(ashfoxWaterSceneComposite(ashfoxWaterComposite(ashfoxBeerLambertBody(vec3(0.8, 0.5, 0.2), vec3(0.02, 0.05, 0.06), ashfoxBeerLambert(vec3(0.45, 0.09, 0.05), 2.0)), vec3(0.5, 0.6, 0.7), ashfoxBeerLambert(vec3(0.45, 0.09, 0.05), 2.0), ${gf(f)}, ashfoxWaterSurfaceAlpha(ashfoxBeerLambert(vec3(0.45, 0.09, 0.05), 2.0), ${gf(f)}, 0.06), 1.0), vec3(0.1, 0.9, 0.6), ashfoxWaterCompositeAlpha(ashfoxWaterSurfaceAlpha(ashfoxBeerLambert(vec3(0.45, 0.09, 0.05), 2.0), ${gf(f)}, 0.06), 1.0)), 1.0)`,
    );
  }
  p1.push(
    `vec4(ashfoxWaterComposite(vec3(0.01, 0.02, 0.03), vec3(0.5, 0.6, 0.7), ashfoxBeerLambert(vec3(0.4, 0.4, 0.4), 0.1), 0.4, ashfoxWaterSurfaceAlpha(ashfoxBeerLambert(vec3(0.4, 0.4, 0.4), 0.1), 0.4, 0.06), 0.0), ashfoxWaterCompositeAlpha(ashfoxWaterSurfaceAlpha(ashfoxBeerLambert(vec3(0.4, 0.4, 0.4), 0.1), 0.4, 0.06), 0.0))`,
  );

  // Probe 2: Refraction offsets, optical depths, sun caustics, underwater rays, foam.
  const sunA = norm([0.7, 0.7, 0]);
  const sunB = norm([0, 0.7, 0.7]);
  const nightSun = norm([0.5, -0.24, -0.5]);
  const p2: string[] = [
    `vec4(ashfoxWaterRefractOffset(vec3(0.35, 0.88, -0.32), 0.0, 0.6, 24.0), ashfoxWaterRefractOffset(vec3(0.35, 0.88, -0.32), 0.25, 0.6, 24.0))`,
    `vec4(ashfoxWaterRefractOffset(vec3(0.35, 0.88, -0.32), 1.5, 0.6, 24.0), ashfoxWaterRefractOffset(vec3(1.0, 0.0, 1.0), 10.0, 5.0, 24.0))`,
    `vec4(waterOpticalDepths(vec3(7.0, 0.0, 0.0), vec3(7.0, -0.25, 0.0)), waterOpticalDepths(vec3(1.0, 0.0, 1.0), vec3(3.0, 2.0, 1.0)))`,
    `vec4(ashfoxWaterSunCaustics(vec3(1.0, -1.5, 1.0), 0.0, ${gv(sunA)}, 1.0, 1.0, ${gv(clearExt)}, 2.0), 0.0)`,
    `vec4(ashfoxWaterSunCaustics(vec3(1.0, -1.5, 1.0), 0.0, ${gv(sunB)}, 1.0, 1.0, ${gv(clearExt)}, 2.0), 0.0)`,
    `vec4(ashfoxWaterSunCaustics(vec3(1.0, -1.0, 1.0), 0.0, ${gv(nightSun)}, 1.0, 1.0, ${gv(clearExt)}, 2.0), 0.0)`,
    // Caustic sun+view extinction check
    `vec4(ashfoxWaterSunCaustics(vec3(1.0, -2.0, 1.0), 0.0, vec3(0.6, 0.8, 0.0), 1.0, 1.0, vec3(0.0), 2.0), 0.0)`,
    `vec4(waterBedCausticLight(ashfoxWaterSunCaustics(vec3(1.0, -2.0, 1.0), 0.0, vec3(0.6, 0.8, 0.0), 1.0, 1.0, vec3(0.48, 0.14, 0.09), 2.0), vec3(1.0, 0.9, 0.8), vec3(0.48, 0.14, 0.09), 3.0), 0.0)`,
    // Underwater rays (day, 2x strength, zero strength, night)
    `vec4(waterUnderwaterRays(vec2(1.0, 1.0), 1.0, 0.8, 1.0, 1.0), waterUnderwaterRays(vec2(1.0, 1.0), 1.0, 0.8, 1.0, 2.0), waterUnderwaterRays(vec2(1.0, 1.0), 1.0, 0.8, 1.0, 0.0), waterUnderwaterRays(vec2(1.0, 1.0), 1.0, -0.1, 1.0, 1.0))`,
    // Foam styles: (none shore, contact shore, contact deep, rapids cascade)
    `vec4(ashfoxWaterFoam(0.04, vec2(2.3, 1.7), 0.8, 0.9, 0.0, 0.65, 0.38, 1.8), ashfoxWaterFoam(0.04, vec2(2.3, 1.7), 0.8, 0.0, 1.0, 0.65, 0.38, 1.8), ashfoxWaterFoam(5.0, vec2(2.3, 1.7), 0.8, 0.0, 1.0, 0.65, 0.38, 1.8), ashfoxWaterFoam(5.0, vec2(2.3, 1.7), 0.8, 0.9, 3.0, 0.65, 0.38, 1.8))`,
    // Day vs night foam irradiance
    `vec4(ashfoxWaterIrradiance(vec3(0.45, 0.62, 0.82), vec3(1.0, 0.96, 0.88), 0.7).r, ashfoxWaterIrradiance(vec3(0.015, 0.025, 0.05), vec3(0.0), 0.0).r, waveFade(16.0), waveFade(56.0))`,
  ];

  // Probe 3: Water Gerstner motion + analytical tangents vs CPU evalWaterGerstner.
  const ref = WATER_MOTION_REFERENCE;
  const motionCases = [
    [ref, 0],
    [ref, 0.73],
    [{ ...ref, marine: 0 }, 0.73],
    [{ ...ref, depth: 0 }, 0.73],
    [{ ...ref, cascY: 1 }, 0.73],
  ] as const;
  const p3: string[] = [];
  for (const [v, t] of motionCases) {
    const args = `vec2(${gf(v.x)}, ${gf(v.z)}), vec2(${gf(v.fx)}, ${gf(v.fz)}), ${gf(v.depth * 64 + v.marine)}, vec2(${gf(v.cascX)}, ${gf(v.cascY)}), ${gv(v.motion!)}, ${gf(t)}`;
    p3.push(`vec4(ashfoxWaterMotion(${args}, vec3(1.0, 0.0, 0.0)), 1.0)`);
  }
  const refArgs = `vec2(${gf(ref.x)}, ${gf(ref.z)}), vec2(${gf(ref.fx)}, ${gf(ref.fz)}), ${gf(ref.depth * 64 + ref.marine)}, vec2(${gf(ref.cascX)}, ${gf(ref.cascY)}), ${gv(ref.motion!)}, 0.73`;
  p3.push(`vec4(ashfoxWaterMotion(${refArgs}, vec3(0.0, 1.0, 0.0)), 1.0)`);
  p3.push(`vec4(ashfoxWaterMotion(${refArgs}, vec3(0.0, 0.0, 1.0)), 1.0)`);

  const [r1, r2, r3] = await runWebgl2Probes([
    {
      label: 'water-optics-1',
      glsl: opticsGlsl,
      main: probeSwitch(p1),
      count: p1.length,
    },
    {
      label: 'water-optics-2',
      glsl: `${opticsGlsl}\n${waveFadeFn}`,
      main: probeSwitch(p2),
      count: p2.length,
    },
    {
      label: 'water-motion',
      glsl: opticsGlsl,
      main: probeSwitch(p3),
      count: p3.length,
    },
  ]);

  // Verify Probe 1
  for (let i = 0; i < ggxCases.length; i++) {
    const [label, , , contributes] = ggxCases[i]!;
    const val = r1![i]![0];
    assert.ok(Number.isFinite(val) && val >= 0, `${label}: ${val}`);
    if (contributes) assert.ok(val > 0, `${label} > 0`);
    else assert.equal(val, 0, `${label} == 0`);
  }
  const t0 = p1TransStart;
  near(r1![t0]![0], 1, 1e-5, 'contact R');
  near(r1![t0]![1], 1, 1e-5, 'contact G');
  near(r1![t0]![2], 1, 1e-5, 'contact B');
  assert.ok(r1![t0 + 1]![0] > 0.55 && r1![t0 + 1]![1] > 0.8 && r1![t0 + 1]![2] > 0.85);
  assert.ok(
    r1![t0 + 2]![0] < 0.001 &&
      r1![t0 + 2]![2] > r1![t0 + 2]![1] &&
      r1![t0 + 2]![1] > r1![t0 + 2]![0],
  );
  near(r1![t0 + 4]![0], r1![t0 + 3]![0], 0.002, 'deep ocean R converges to scatter');
  assert.ok(r1![t0 + 4]![2] > r1![t0 + 4]![0] * 4, 'deep ocean blue > 4x red');
  assert.deepEqual([...r1![t0 + 5]!], [0, 0, 0, 0], 'night sun irradiance and SSS are zero');
  near(r1![t0 + 6]![0], 1, 1e-5);
  assert.ok(r1![t0 + 6]![3] > 0, 'daylight SSS positive');
  near(r1![t0 + 7]![0], 0.02, 1e-5, 'Fresnel F0');
  assert.ok(r1![t0 + 7]![1] >= 0.94 && r1![t0 + 7]![1] <= 0.96, 'grazing Fresnel');
  near(r1![t0 + 7]![2], 0.06, 1e-5, 'shallow alpha floor');
  assert.ok(r1![t0 + 7]![3] > 0.9, 'deep alpha near opaque');
  near(r1![t0 + 8]![0], 0, 1e-5);
  near(r1![t0 + 8]![1], 0.5, 1e-5);
  near(r1![t0 + 8]![2], 1, 1e-5);
  near(r1![t0 + 8]![3], 1.28, 1e-4, 'softShoulderCap');

  // Verify RGB Beer-Lambert single-application composite
  const transmit = [Math.exp(-0.9), Math.exp(-0.18), Math.exp(-0.1)];
  const inSc = [0.02, 0.05, 0.06];
  const bed = [0.8, 0.5, 0.2];
  const refl = [0.5, 0.6, 0.7];
  [0.02, 0.4, 0.96].forEach((f, idx) => {
    const actual = r1![p1CompStart + idx]!;
    for (let c = 0; c < 3; c++) {
      const exp = (bed[c]! * transmit[c]! + inSc[c]! * (1 - transmit[c]!)) * (1 - f) + refl[c]! * f;
      near(actual[c]!, exp, 1e-4, `composite F=${f} ch${c}`);
    }
  });
  const noScene = r1![p1CompStart + 3]!;
  const clearT = Math.exp(-0.04);
  const blendedNoScene = [0, 1, 2].map(
    (c) => noScene[c]! * noScene[3] + [0.1, 0.9, 0.6][c]! * (1 - noScene[3]),
  );
  [0, 1, 2].forEach((c) => {
    const exp =
      refl[c]! * 0.4 +
      [0.01, 0.02, 0.03][c]! * (1 - clearT) * 0.6 +
      [0.1, 0.9, 0.6][c]! * clearT * 0.6;
    near(blendedNoScene[c]!, exp, 1e-4, `no-scene composite ch${c}`);
  });

  // Verify Probe 2
  assert.deepEqual([r2![0]![0], r2![0]![1]], [0, 0], 'zero refraction offset at contact');
  const mShallow = Math.hypot(r2![0]![2], r2![0]![3]);
  const mMid = Math.hypot(r2![1]![0], r2![1]![1]);
  const mExtreme = Math.hypot(r2![1]![2], r2![1]![3]);
  assert.ok(mShallow > 0 && mMid > mShallow && mExtreme <= 24 + 1e-4);
  near(r2![2]![1], 0.25, 1e-5, 'vertical depth');
  assert.equal(r2![2]![3], 0, 'upward water optical depth is 0');
  assert.ok(r2![3]![1] > 0, 'sun caustics positive');
  assert.ok(Math.abs(r2![3]![1] - r2![4]![1]) > 0.005, 'azimuth rotation shifts caustic sample');
  assert.deepEqual([r2![5]![0], r2![5]![1], r2![5]![2]], [0, 0, 0], 'night caustics zero');
  const sunPath = 2 / Math.sqrt(1 - (0.6 * 0.7501875) ** 2);
  [0.48, 0.14, 0.09].forEach((k, c) => {
    near(
      r2![7]![c]!,
      r2![6]![c]! * [1, 0.9, 0.8][c]! * Math.exp(-k * (sunPath + 3)),
      1e-4,
      `caustic path ch${c}`,
    );
  });
  assert.ok(r2![8]![0] > 0, 'underwater rays visible in sun');
  near(r2![8]![1], r2![8]![0] * 2, 1e-4);
  assert.equal(r2![8]![2], 0);
  assert.equal(r2![8]![3], 0);
  assert.equal(r2![9]![0], 0, 'foam style none = 0');
  assert.ok(r2![9]![1] > 0, 'contact shore foam > 0');
  assert.equal(r2![9]![2], 0, 'open deep water foam = 0');
  assert.ok(r2![9]![3] > 0, 'rapids cascade foam > 0');
  assert.ok(r2![10]![0] > r2![10]![1] * 10, 'day foam irradiance > 10x night');
  assert.equal(r2![10]![2], 1, 'waveFade(16) == 1');
  assert.equal(r2![10]![3], 0, 'waveFade(56) == 0');

  // Verify Probe 3 (water motion vs CPU evalWaterGerstner + finite-diff tangents)
  motionCases.forEach(([v, t], i) => {
    const disp = r3![i]!;
    const expected = evalWaterGerstner(v, t);
    near(v.x + disp[0], expected[0], 1e-4, `motion x case ${i}`);
    near(v.y + disp[1], expected[1], 1e-4, `motion y case ${i}`);
    near(v.z + disp[2], expected[2], 1e-4, `motion z case ${i}`);
    if (!v.depth || v.cascY) {
      near(disp[0], 0, 1e-5);
      near(disp[1], 0, 1e-5);
      near(disp[2], 0, 1e-5);
    }
  });
  const eps = 1e-4;
  for (const [axis, idx] of [
    ['x', motionCases.length],
    ['z', motionCases.length + 1],
  ] as const) {
    const plus = evalWaterGerstner({ ...ref, [axis]: ref[axis] + eps }, 0.73);
    const minus = evalWaterGerstner({ ...ref, [axis]: ref[axis] - eps }, 0.73);
    const analytical = r3![idx]!;
    for (let c = 0; c < 3; c++) {
      const fd = (plus[c]! - minus[c]!) / (2 * eps) - (c === (axis === 'x' ? 0 : 2) ? 1 : 0);
      near(analytical[c]!, fd, 5e-3, `motion d/d${axis} ch${c}`);
    }
  }

  // 3. Real Three.js WebGL2 render of createAshfoxWaterMaterial (day vs night framebuffer readback).
  const pixels = await runBrowserModule<{ day: number[]; night: number[] }>(
    `
    import * as THREE from 'three';
    import { createAshfoxWaterMaterial } from './packages/library/sdk/three/adapters/v185';
    export async function run() {
      const renderer = new THREE.WebGLRenderer({ antialias: false });
      renderer.setSize(32, 32);
      renderer.debug.checkShaderErrors = true;
      renderer.debug.onShaderError = (gl, p, v, f) => {
        throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || ''));
      };
      const scene = new THREE.Scene();
      const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
      cam.position.set(0, 3, 4);
      cam.lookAt(0, 0, 0);
      const geo = new THREE.PlaneGeometry(8, 8);
      geo.rotateX(-Math.PI / 2);
      geo.setAttribute('_sky_edge', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 4).fill(1), 4));
      const mesh = new THREE.Mesh(geo);
      const mat = createAshfoxWaterMaterial(new Set([mesh]));
      mesh.material = mat;
      scene.add(mesh);
      const rt = new THREE.WebGLRenderTarget(32, 32, { type: THREE.FloatType });
      const readCenter = (sunY: number) => {
        mat.uniforms.uSunDir.value.set(0.3, sunY, 0.4).normalize();
        mat.uniforms.uSunColor.value.set(sunY > 0 ? 1 : 0, sunY > 0 ? 0.96 : 0, sunY > 0 ? 0.88 : 0);
        mat.uniforms.uSkyColor.value.set(sunY > 0 ? 0.35 : 0.02, sunY > 0 ? 0.58 : 0.03, sunY > 0 ? 0.88 : 0.07);
        renderer.setRenderTarget(rt);
        renderer.render(scene, cam);
        const buf = new Float32Array(4);
        renderer.readRenderTargetPixels(rt, 16, 16, 1, 1, buf);
        return Array.from(buf);
      };
      const day = readCenter(0.75);
      const night = readCenter(-0.3);
      rt.dispose(); mat.dispose(); geo.dispose(); renderer.dispose();
      return { day, night };
    }
    `,
  );
  const luma = (p: number[]) => 0.2126 * p[0]! + 0.7152 * p[1]! + 0.0722 * p[2]!;
  assert.ok(
    luma(pixels.day) > luma(pixels.night) * 2 && luma(pixels.day) > 0.05,
    `day water brighter than night: ${JSON.stringify(pixels)}`,
  );
  console.log('sdkwateroptics: pure presets + real WebGL2 water optics, motion & render verified');
};

registerTest(runWaterWebglChecks());
