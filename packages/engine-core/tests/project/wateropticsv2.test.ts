import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PerspectiveCamera, Vector3 } from "three";
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from "../../../../library/sdk/spec/look";
import { createAshfoxWaterMaterial } from "../../../../library/sdk/three/adapters/v185";
import { parseWorldSource } from "../../src/project/world";
import { evaluateKernel, type GlslValue } from "../support/glslkernel";
import { testWorldLook, testWorldWater } from "../support/look";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const readRepo = (rel: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

const FRAG = readRepo(
  "library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl",
);
const AUTHORED_FRAG = FRAG.replace(
  /\/\/ @ashfox:generated-start (\w+)[\s\S]*?\/\/ @ashfox:generated-end \1/g,
  "",
);

const KERNEL_SRC = [
  readRepo("library/sdk/shader-core/noise.core.glsl"),
  readRepo("library/sdk/shader-core/waterOptics.core.glsl"),
  readRepo("library/sdk/shader-core/waterSurface.core.glsl"),
].join("\n");
const FRAG_KERNEL_SRC = KERNEL_SRC + "\n" + AUTHORED_FRAG;

const vec = (v: GlslValue): readonly number[] => v as readonly number[];
const scalar = (v: GlslValue): number => v as number;
const assertNear = (actual: number, expected: number): void => {
  assert.ok(
    Math.abs(actual - expected) < 1e-8,
    `${actual} differs from ${expected}`,
  );
};

const testRefractedSampleGeometry = (): void => {
  assert.match(AUTHORED_FRAG, /safeDepth = refrDepth;\s+safeRefrUv = refrUv;/);
  assert.match(
    AUTHORED_FRAG,
    /bedWorldPos = waterScenePosition\(safeRefrUv, safeDepth, uSceneProjectionInverse\)/,
  );
  assert.match(AUTHORED_FRAG, /waterOpticalDepths\(vWorldPos, bedWorldPos\)/);
  assert.match(
    AUTHORED_FRAG,
    /ashfoxWaterSunCaustics\(bedWorldPos, vWorldPos\.y,/,
  );
  assert.match(
    AUTHORED_FRAG,
    /vec4 clip = vec4\(uv \* 2\.0 - 1\.0, depth \* 2\.0 - 1\.0, 1\.0\)/,
  );

  const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
  camera.position.set(-3, 7, 8);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const surface = new Vector3(7, 0, 0);
  const screen = surface.clone().project(camera);
  const surfaceZ = -surface.clone().applyMatrix4(camera.matrixWorldInverse).z;
  assert.ok(screen.x > 0.35, "surface point is off-axis");
  const worldAtSample = (x: number, y: number, z: number): Vector3 => {
    const ndcDepth = new Vector3(0, 0, -z).applyMatrix4(
      camera.projectionMatrix,
    ).z;
    return new Vector3(x, y, ndcDepth).unproject(camera);
  };

  assert.match(
    AUTHORED_FRAG,
    /contactDepthM = .*max\(centerSceneZ - vViewZ, 0\.0\)/,
  );
  assert.match(AUTHORED_FRAG, /ashfoxWaterFoam\(contactDepthM,/);
  for (const [localDepth, refractedDepth] of [
    [0.04, 5],
    [5, 0.04],
  ] as const) {
    const thickness =
      (localDepth * camera.position.distanceTo(surface)) / surfaceZ;
    const [px, py] = vec(
      evaluateKernel(KERNEL_SRC, "ashfoxWaterRefractOffset", [
        [0.5, 0.7, -0.3],
        thickness,
        0.8,
        24,
      ]),
    );
    assert.ok(
      Math.hypot(px!, py!) > 0.3,
      "nonzero displacement can cross a depth edge",
    );
    const bed = worldAtSample(
      screen.x + (2 * px!) / 1920,
      screen.y + (2 * py!) / 1080,
      surfaceZ + refractedDepth,
    );
    const sameRayBed = worldAtSample(
      screen.x,
      screen.y,
      surfaceZ + refractedDepth,
    );
    assert.ok(
      bed.distanceTo(sameRayBed) > 0.001,
      "the selected sample belongs to a different ray",
    );
    const [viewPath, verticalDepth] = vec(
      evaluateKernel(FRAG_KERNEL_SRC, "waterOpticalDepths", [
        surface.toArray(),
        bed.toArray(),
      ]),
    );
    assertNear(viewPath!, surface.distanceTo(bed));
    assertNear(verticalDepth!, surface.y - bed.y);
    assert.ok(
      viewPath! > refractedDepth,
      "off-axis path exceeds camera-space depth difference",
    );

    const contactFoam = scalar(
      evaluateKernel(KERNEL_SRC, "ashfoxWaterFoam", [
        localDepth,
        [2.3, 1.7],
        0.8,
        0,
        1,
        0.65,
        0.38,
        1.8,
      ]),
    );
    assert.equal(
      contactFoam > 0,
      localDepth < 0.1,
      "foam follows the unrefracted side of the edge",
    );
  }
};

const testCausticLightPaths = (): void => {
  const ext = [0.48, 0.14, 0.09];
  const sun = [0.6, 0.8, 0];
  const irradiance = [1, 0.9, 0.8];
  const bed = [1, -2, 1];
  const viewPath = 3;
  const sunPath = 2 / Math.sqrt(1 - (sun[0]! * 0.7501875) ** 2);
  const sample = [bed, 0, sun, 1, 1];
  const pattern = vec(
    evaluateKernel(KERNEL_SRC, "ashfoxWaterSunCaustics", [
      ...sample,
      [0, 0, 0],
    ]),
  );
  const caustics = vec(
    evaluateKernel(KERNEL_SRC, "ashfoxWaterSunCaustics", [...sample, ext]),
  );
  const combined = vec(
    evaluateKernel(FRAG_KERNEL_SRC, "waterBedCausticLight", [
      caustics,
      irradiance,
      ext,
      viewPath,
    ]),
  );
  assert.ok(pattern[0]! > 0);
  for (const [index, coeff] of ext.entries()) {
    assertNear(
      combined[index]!,
      pattern[index]! *
        irradiance[index]! *
        Math.exp(-coeff * (sunPath + viewPath)),
    );
  }
};

const testUpwardUnderwaterRays = (): void => {
  // The camera is below the surface, looking through it toward the sky.
  const camera = [-1, -2, 1];
  const surface = [1, 0, 1];
  const sceneSample = [3, 2, 1];
  assert.ok(surface[1]! > camera[1]! && sceneSample[1]! > surface[1]!);
  assert.equal(
    vec(
      evaluateKernel(FRAG_KERNEL_SRC, "waterOpticalDepths", [
        surface,
        sceneSample,
      ]),
    )[1],
    0,
  );
  assert.match(
    AUTHORED_FRAG,
    /uwRays = waterUnderwaterRays\(worldXZ, t, L\.y, .* godRayGain\)/,
  );
  assert.match(AUTHORED_FRAG, /uwSurfCol = .*sunIrrad \* uwRays/);
  const rays = (sunY: number, clearSky: number, strength: number) =>
    scalar(
      evaluateKernel(FRAG_KERNEL_SRC, "waterUnderwaterRays", [
        [1, 1],
        1,
        sunY,
        clearSky,
        strength,
      ]),
    );
  assert.ok(
    rays(0.8, 1, 1) > 0,
    "direct sunlight is visible in the upward view without a bed",
  );
  assertNear(rays(0.8, 1, 2), rays(0.8, 1, 1) * 2);
  assert.equal(rays(0.8, 1, 0), 0);
  assert.equal(rays(-0.1, 1, 1), 0);
  assert.equal(rays(0.8, 0, 1), 0);
};

const testTransmittanceAndScatter = (): void => {
  const waterLib = testWorldWater("wateropticsv2_trans.ashfox");
  const clearLake = waterLib.presets.clear_lake;
  const deepOcean = waterLib.presets.deep_ocean;

  // Contact line (0 m view and sun path): 100% transmittance, zero seam.
  const contact = vec(
    evaluateKernel(KERNEL_SRC, "ashfoxWaterTransmittance", [
      [...clearLake.extinctionPerMeter],
      0,
      0,
    ]),
  );
  assert.deepEqual(
    contact,
    [1, 1, 1],
    "contact line transmittance is identity",
  );

  // AC 1: clear_lake shows the bed clearly within 0.5 m depth (overhead + 45 deg sun).
  const shallowClear = vec(
    evaluateKernel(KERNEL_SRC, "ashfoxWaterTransmittance", [
      [...clearLake.extinctionPerMeter],
      0.5,
      0.55,
    ]),
  );
  assert.ok(
    shallowClear[0]! > 0.55,
    `clear_lake R transmit at 0.5m: ${shallowClear[0]}`,
  );
  assert.ok(
    shallowClear[1]! > 0.8,
    `clear_lake G transmit at 0.5m: ${shallowClear[1]}`,
  );
  assert.ok(
    shallowClear[2]! > 0.85,
    `clear_lake B transmit at 0.5m: ${shallowClear[2]}`,
  );

  // AC 1: deep_ocean reaches its extinction colour by 8 m (red extinguished, deep scatter dominates).
  const deepTrans = vec(
    evaluateKernel(KERNEL_SRC, "ashfoxWaterTransmittance", [
      [...deepOcean.extinctionPerMeter],
      8.0,
      9.0,
    ]),
  );
  assert.ok(
    deepTrans[0]! < 0.001,
    `deep_ocean R extinguished at 8m: ${deepTrans[0]}`,
  );
  assert.ok(
    deepTrans[2]! > deepTrans[1]! && deepTrans[1]! > deepTrans[0]!,
    "blue > green > red",
  );

  // Single-scatter equilibrium + Beer-Lambert body converges to scatter colour at 8 m.
  const inScatter = vec(
    evaluateKernel(KERNEL_SRC, "ashfoxWaterSingleScatter", [
      [...deepOcean.scatterAlbedo],
      [1.0, 0.96, 0.88],
      [0.45, 0.62, 0.82],
    ]),
  );
  const brightBed = [0.9, 0.85, 0.7];
  const deepBody = vec(
    evaluateKernel(KERNEL_SRC, "ashfoxBeerLambertBody", [
      brightBed,
      inScatter,
      deepTrans,
    ]),
  );
  assert.ok(
    Math.abs(deepBody[0]! - inScatter[0]!) < 0.002,
    `deep_ocean R converges to extinction scatter (${deepBody[0]} vs ${inScatter[0]})`,
  );
  assert.ok(
    deepBody[2]! > deepBody[0]! * 4,
    "deep_ocean body is deep blue, not warm bed",
  );
};

const testThicknessRefraction = (): void => {
  const normal = [0.35, 0.88, -0.32];
  const atContact = vec(
    evaluateKernel(KERNEL_SRC, "ashfoxWaterRefractOffset", [
      normal,
      0,
      0.6,
      24,
    ]),
  );
  assert.deepEqual(
    atContact,
    [0, 0],
    "zero offset at contact line prevents edge smear",
  );

  const mag = (v: readonly number[]) => Math.hypot(v[0]!, v[1]!);
  const shallow = mag(
    vec(
      evaluateKernel(KERNEL_SRC, "ashfoxWaterRefractOffset", [
        normal,
        0.25,
        0.6,
        24,
      ]),
    ),
  );
  const mid = mag(
    vec(
      evaluateKernel(KERNEL_SRC, "ashfoxWaterRefractOffset", [
        normal,
        1.5,
        0.6,
        24,
      ]),
    ),
  );
  const deep = mag(
    vec(
      evaluateKernel(KERNEL_SRC, "ashfoxWaterRefractOffset", [
        normal,
        6.0,
        0.6,
        24,
      ]),
    ),
  );
  assert.ok(
    shallow > 0 && mid > shallow && deep > mid,
    "offset grows monotonically with thickness",
  );

  const extreme = mag(
    vec(
      evaluateKernel(KERNEL_SRC, "ashfoxWaterRefractOffset", [
        [1, 0, 1],
        10,
        5.0,
        24,
      ]),
    ),
  );
  assert.ok(extreme <= 24 + 1e-6, `offset is clamped to maxPx (${extreme})`);
};

const testSunDrivenCausticsAndTiers = (): void => {
  const waterLib = testWorldWater("wateropticsv2_caustics.ashfox");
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
        evaluateKernel(KERNEL_SRC, "ashfoxWaterSunCaustics", [
          bed,
          0,
          sunA,
          1.0,
          1,
          ext,
        ]),
      );
      const b = vec(
        evaluateKernel(KERNEL_SRC, "ashfoxWaterSunCaustics", [
          bed,
          0,
          sunB,
          1.0,
          1,
          ext,
        ]),
      );
      energyA += a[1]!;
      diffSum += Math.abs(a[1]! - b[1]!);
    }
  }
  assert.ok(
    energyA > 0.2,
    `sun caustics produce positive bed irradiance (${energyA})`,
  );
  assert.ok(
    diffSum > 0.1,
    `90 deg azimuth rotation shifts bed pattern (diff=${diffSum})`,
  );

  // AC 2: night (sun below horizon) fades caustics to exactly 0.
  const nightSun = norm([0.5, -0.24, -0.5]);
  const atNight = vec(
    evaluateKernel(KERNEL_SRC, "ashfoxWaterSunCaustics", [
      [1, -1, 1],
      0,
      nightSun,
      1.0,
      1,
      ext,
    ]),
  );
  assert.deepEqual(atNight, [0, 0, 0], "caustics are exactly zero at night");

  // AC 2: overcast_moody cloud coverage (0.82) drives clearSkyGate to 0.
  const overcast = lookFor("overcast_moody");
  const sunlit = lookFor("sunlit_voxel");
  const clearGate = (cov: number) => {
    const t = Math.min(1, Math.max(0, (cov - 0.55) / (0.8 - 0.55)));
    return 1 - t * t * (3 - 2 * t);
  };
  assert.equal(
    clearGate(overcast.clouds.coverage),
    0,
    "overcast_moody fades caustics to 0",
  );
  assert.equal(
    clearGate(sunlit.clouds.coverage),
    1,
    "sunlit_voxel keeps full caustics",
  );

  // Tier key waterCausticOctaves (2, 2, 1, 1) and Three.js uniform binding.
  const expected: Record<LookQualityTier, 1 | 2> = {
    ultra: 2,
    high: 2,
    balanced: 1,
    mobile: 1,
  };
  for (const [tier, octaves] of Object.entries(expected) as [
    LookQualityTier,
    1 | 2,
  ][]) {
    assert.equal(
      LOOK_QUALITY_TIERS[tier].waterCausticOctaves,
      octaves,
      `${tier} octaves`,
    );
    const mat = createAshfoxWaterMaterial(new Set(), undefined, {
      quality: tier,
    });
    assert.equal(
      mat.uniforms.uWaterCausticOctaves!.value,
      octaves,
      `${tier} uniform`,
    );
    mat.dispose();
  }
};

const testProceduralFoamAndTombstones = (): void => {
  // AC 3: contact foam at shores/obstacles; zero in open deep water away from crests.
  const evalFoam = (
    depthM: number,
    crest: number,
    style: number,
    persistenceS = 1.8,
  ) =>
    scalar(
      evaluateKernel(KERNEL_SRC, "ashfoxWaterFoam", [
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
    assert.ok(
      evalFoam(0.04, 0, style) > 0,
      `style ${style} produces contact foam at shore/rock`,
    );
    assert.equal(
      evalFoam(5.0, 0, style),
      0,
      `style ${style} is zero in open deep water`,
    );
  }
  assert.equal(evalFoam(0.04, 0.9, 0), 0, "style none produces zero foam");
  assert.ok(
    evalFoam(5.0, 0.9, 2) > 0,
    "surf style couples wave crests to foam",
  );

  // AC 4: tombstones — no legacy foam or caustic code remains in worldWater.frag.glsl.
  const optics = readRepo("library/sdk/shader-core/waterOptics.core.glsl");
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
    assert.doesNotMatch(
      AUTHORED_FRAG,
      legacy,
      `worldWater.frag.glsl tombstone ${legacy.source}`,
    );
  }
  assert.doesNotMatch(
    optics,
    /\bashfoxWaterCaustics\b/,
    "waterOptics tombstone",
  );
  // 2.5 m fallback is documented and used only on the non-post path.
  assert.match(FRAG, /Non-post fallback[\s\S]*?2\.5;/);
};

testTransmittanceAndScatter();
testThicknessRefraction();
testSunDrivenCausticsAndTiers();
testProceduralFoamAndTombstones();
testRefractedSampleGeometry();
testCausticLightPaths();
testUpwardUnderwaterRays();
console.log("wateropticsv2 tests ok");
