import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { createAshfoxWaterMaterial } from '../../../../packages/library/sdk/three/adapters/v185';
import { parseWorldSource } from '../../src/project/world';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';
import { testWorldLook, testWorldWater } from '../support/look';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const FRAG = readRepo('packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl');
const AUTHORED_FRAG = FRAG.replace(
  /\/\/ @ashfox:generated-start (\w+)[\s\S]*?\/\/ @ashfox:generated-end \1/g,
  '',
);

const KERNEL_SRC = [
  readRepo('packages/library/sdk/shader-core/noise.core.glsl'),
  readRepo('packages/library/sdk/shader-core/waterOptics.core.glsl'),
  readRepo('packages/library/sdk/shader-core/waterSurface.core.glsl'),
].join('\n');

const vec = (v: GlslValue): readonly number[] => v as readonly number[];
const scalar = (v: GlslValue): number => v as number;

const testTransmittanceAndScatter = (): void => {
  const waterLib = testWorldWater('wateropticsv2_trans.ashfox');
  const clearLake = waterLib.presets.clear_lake;
  const deepOcean = waterLib.presets.deep_ocean;

  // Contact line (0 m view and sun path): 100% transmittance, zero seam.
  const contact = vec(
    evaluateKernel(KERNEL_SRC, 'ashfoxWaterTransmittance', [
      [...clearLake.extinctionPerMeter],
      0,
      0,
    ]),
  );
  assert.deepEqual(contact, [1, 1, 1], 'contact line transmittance is identity');

  // AC 1: clear_lake shows the bed clearly within 0.5 m depth (overhead + 45 deg sun).
  const shallowClear = vec(
    evaluateKernel(KERNEL_SRC, 'ashfoxWaterTransmittance', [
      [...clearLake.extinctionPerMeter],
      0.5,
      0.55,
    ]),
  );
  assert.ok(shallowClear[0]! > 0.55, `clear_lake R transmit at 0.5m: ${shallowClear[0]}`);
  assert.ok(shallowClear[1]! > 0.8, `clear_lake G transmit at 0.5m: ${shallowClear[1]}`);
  assert.ok(shallowClear[2]! > 0.85, `clear_lake B transmit at 0.5m: ${shallowClear[2]}`);

  // AC 1: deep_ocean reaches its extinction colour by 8 m (red extinguished, deep scatter dominates).
  const deepTrans = vec(
    evaluateKernel(KERNEL_SRC, 'ashfoxWaterTransmittance', [
      [...deepOcean.extinctionPerMeter],
      8.0,
      9.0,
    ]),
  );
  assert.ok(deepTrans[0]! < 0.001, `deep_ocean R extinguished at 8m: ${deepTrans[0]}`);
  assert.ok(deepTrans[2]! > deepTrans[1]! && deepTrans[1]! > deepTrans[0]!, 'blue > green > red');

  // Single-scatter equilibrium + Beer-Lambert body converges to scatter colour at 8 m.
  const inScatter = vec(
    evaluateKernel(KERNEL_SRC, 'ashfoxWaterSingleScatter', [
      [...deepOcean.scatterAlbedo],
      [1.0, 0.96, 0.88],
      [0.45, 0.62, 0.82],
    ]),
  );
  const brightBed = [0.9, 0.85, 0.7];
  const deepBody = vec(
    evaluateKernel(KERNEL_SRC, 'ashfoxBeerLambertBody', [brightBed, inScatter, deepTrans]),
  );
  assert.ok(
    Math.abs(deepBody[0]! - inScatter[0]!) < 0.002,
    `deep_ocean R converges to extinction scatter (${deepBody[0]} vs ${inScatter[0]})`,
  );
  assert.ok(deepBody[2]! > deepBody[0]! * 4, 'deep_ocean body is deep blue, not warm bed');
};

const testThicknessRefraction = (): void => {
  const normal = [0.35, 0.88, -0.32];
  const atContact = vec(
    evaluateKernel(KERNEL_SRC, 'ashfoxWaterRefractOffset', [normal, 0, 0.6, 24]),
  );
  assert.deepEqual(atContact, [0, 0], 'zero offset at contact line prevents edge smear');

  const mag = (v: readonly number[]) => Math.hypot(v[0]!, v[1]!);
  const shallow = mag(
    vec(evaluateKernel(KERNEL_SRC, 'ashfoxWaterRefractOffset', [normal, 0.25, 0.6, 24])),
  );
  const mid = mag(
    vec(evaluateKernel(KERNEL_SRC, 'ashfoxWaterRefractOffset', [normal, 1.5, 0.6, 24])),
  );
  const deep = mag(
    vec(evaluateKernel(KERNEL_SRC, 'ashfoxWaterRefractOffset', [normal, 6.0, 0.6, 24])),
  );
  assert.ok(
    shallow > 0 && mid > shallow && deep > mid,
    'offset grows monotonically with thickness',
  );

  const extreme = mag(
    vec(evaluateKernel(KERNEL_SRC, 'ashfoxWaterRefractOffset', [[1, 0, 1], 10, 5.0, 24])),
  );
  assert.ok(extreme <= 24 + 1e-6, `offset is clamped to maxPx (${extreme})`);
};

const testSunDrivenCausticsAndTiers = (): void => {
  const waterLib = testWorldWater('wateropticsv2_caustics.ashfox');
  const lookFor = (preset: string) =>
    testWorldLook(
      parseWorldSource(
        `ashfox 1\nworld look_probe {\n  terrain { size = 64u; chunk_size = 64u; seed = 1; }\n  look { preset = ${preset}; }\n}\n`,
        `look_${preset}.ashfox`,
      ),
    );
  const ext = [...waterLib.presets.clear_lake.extinctionPerMeter];
  const norm = (v: readonly number[]) => {
    const l = Math.hypot(v[0]!, v[1]!, v[2]!);
    return [v[0]! / l, v[1]! / l, v[2]! / l];
  };
  const sunA = norm([0.7, 0.7, 0.0]);
  const sunB = norm([0.0, 0.7, 0.7]); // 90 deg azimuth rotation

  // AC 2: rotating sun azimuth by 90 deg shifts the projected caustic pattern on the bed.
  let diffSum = 0;
  let energyA = 0;
  for (let gx = 0; gx < 5; gx += 1) {
    for (let gz = 0; gz < 5; gz += 1) {
      const bed = [gx * 0.6 + 0.3, -1.5, gz * 0.6 + 0.3];
      const a = vec(
        evaluateKernel(KERNEL_SRC, 'ashfoxWaterSunCaustics', [bed, 0, sunA, 1.0, 1, ext, 2]),
      );
      const b = vec(
        evaluateKernel(KERNEL_SRC, 'ashfoxWaterSunCaustics', [bed, 0, sunB, 1.0, 1, ext, 2]),
      );
      energyA += a[1]!;
      diffSum += Math.abs(a[1]! - b[1]!);
    }
  }
  assert.ok(energyA > 0.2, `sun caustics produce positive bed irradiance (${energyA})`);
  assert.ok(diffSum > 0.1, `90 deg azimuth rotation shifts bed pattern (diff=${diffSum})`);

  // AC 2: night (sun below horizon) fades caustics to exactly 0.
  const nightSun = norm([0.5, -0.24, -0.5]);
  const atNight = vec(
    evaluateKernel(KERNEL_SRC, 'ashfoxWaterSunCaustics', [[1, -1, 1], 0, nightSun, 1.0, 1, ext, 2]),
  );
  assert.deepEqual(atNight, [0, 0, 0], 'caustics are exactly zero at night');

  // AC 2: overcast_moody cloud coverage (0.82) drives clearSkyGate to 0.
  const overcast = lookFor('overcast_moody');
  const sunlit = lookFor('sunlit_voxel');
  const clearGate = (cov: number) => {
    const t = Math.min(1, Math.max(0, (cov - 0.55) / (0.8 - 0.55)));
    return 1 - t * t * (3 - 2 * t);
  };
  assert.equal(clearGate(overcast.clouds.coverage), 0, 'overcast_moody fades caustics to 0');
  assert.equal(clearGate(sunlit.clouds.coverage), 1, 'sunlit_voxel keeps full caustics');

  // Tier key waterCausticOctaves (2, 2, 1, 1) and Three.js uniform binding.
  const expected: Record<LookQualityTier, 1 | 2> = {
    ultra: 2,
    high: 2,
    balanced: 1,
    mobile: 1,
  };
  for (const [tier, octaves] of Object.entries(expected) as [LookQualityTier, 1 | 2][]) {
    assert.equal(LOOK_QUALITY_TIERS[tier].waterCausticOctaves, octaves, `${tier} octaves`);
    const mat = createAshfoxWaterMaterial(new Set(), undefined, {
      quality: tier,
    });
    assert.equal(mat.uniforms.uWaterCausticOctaves!.value, octaves, `${tier} uniform`);
    mat.dispose();
  }
};

const testProceduralFoamAndTombstones = (): void => {
  // AC 3: contact foam at shores/obstacles; zero in open deep water away from crests.
  const evalFoam = (depthM: number, crest: number, style: number, persistenceS = 1.8) =>
    scalar(
      evaluateKernel(KERNEL_SRC, 'ashfoxWaterFoam', [
        depthM,
        [2.3, 1.7],
        0.8,
        crest,
        style,
        0.65,
        0.38,
        persistenceS,
      ]),
    );
  for (const style of [1, 2, 3]) {
    assert.ok(evalFoam(0.04, 0, style) > 0, `style ${style} produces contact foam at shore/rock`);
    assert.equal(evalFoam(5.0, 0, style), 0, `style ${style} is zero in open deep water`);
  }
  assert.equal(evalFoam(0.04, 0.9, 0), 0, 'style none produces zero foam');
  assert.ok(evalFoam(5.0, 0.9, 3) > 0, 'rapids/waterfall cascade mask produces foam');
  assert.doesNotMatch(
    AUTHORED_FRAG,
    /vWaveCrest.*foamCrest|foamCrest.*vWaveCrest/,
    'open-ocean wave crest does not drive foam',
  );
  assert.doesNotMatch(
    readRepo('packages/library/sdk/shader-core/waterSurface.core.glsl'),
    /\btrailFoam\b|\btrailEnv\b/,
    'trailFoam envelope deleted',
  );
  // Foam is lit by scene irradiance (dark at night, bright in daylight).
  assert.match(
    AUTHORED_FRAG,
    /foamCol\s*=\s*vec3\(ASHFOX_FOAM_RGB\)\s*\*\s*ashfoxWaterIrradiance\(/,
  );
  const dayIrrad = vec(
    evaluateKernel(KERNEL_SRC, 'ashfoxWaterIrradiance', [
      [0.45, 0.62, 0.82],
      [1.0, 0.96, 0.88],
      0.7,
    ]),
  );
  const nightIrrad = vec(
    evaluateKernel(KERNEL_SRC, 'ashfoxWaterIrradiance', [
      [0.015, 0.025, 0.05],
      [0.0, 0.0, 0.0],
      0.0,
    ]),
  );
  assert.ok(
    nightIrrad[0]! < 0.06 && dayIrrad[0]! > nightIrrad[0]! * 10,
    'night foam irradiance stays dark compared to daylight',
  );
  // Sky fallback removes duplicate 220-power sun-disc peak (GGX owns specular).
  const optics = readRepo('packages/library/sdk/shader-core/waterOptics.core.glsl');
  assert.doesNotMatch(
    optics,
    /pow\(sunDot,\s*220\.0\)/,
    'no duplicate sun-disc peak in sky fallback',
  );
  assert.doesNotMatch(
    AUTHORED_FRAG,
    /centerSceneZ\s*\+\s*0\.025\s*<\s*vViewZ/,
    'no redundant manual depth discard',
  );
  assert.doesNotMatch(
    AUTHORED_FRAG,
    /baseUv\s*\+=\s*0\.38\s*\*\s*vec2\(ashfoxValueNoise/,
    'no Three-only static ripple UV warp',
  );

  // AC 4: tombstones — no legacy foam or caustic code remains in worldWater.frag.glsl.
  for (const legacy of [
    /\bashfoxWaterCaustics\b/,
    /\bashfoxWaterFoamScale\b/,
    /\bashfoxSurfaceFoamWeight\b/,
    /\bashfoxCascadeFoamWeight\b/,
    /\bfbm2\b/,
    /\bcontactFoam\b/,
    /\brapidsFoam\b/,
    /\bfallFoam\b/,
    /\bcrestFoam\b/,
    /\bimpactFoam\b/,
    /\bwaveCapFoam\b/,
    /\buUseResolvedExtinction\b/,
  ]) {
    assert.doesNotMatch(AUTHORED_FRAG, legacy, `worldWater.frag.glsl tombstone ${legacy.source}`);
  }
  assert.doesNotMatch(optics, /\bashfoxWaterCaustics\b/, 'waterOptics tombstone');
  // 2.5 m fallback is documented and used only on the non-post path.
  assert.match(FRAG, /Non-post fallback[\s\S]*?2\.5;/);
};

testTransmittanceAndScatter();
testThicknessRefraction();
testSunDrivenCausticsAndTiers();
testProceduralFoamAndTombstones();
console.log('wateropticsv2 tests ok');
