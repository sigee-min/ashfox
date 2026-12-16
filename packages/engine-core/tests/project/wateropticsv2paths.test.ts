import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PerspectiveCamera, Vector3 } from 'three';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';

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
const FRAG_KERNEL_SRC = KERNEL_SRC + '\n' + AUTHORED_FRAG;

const vec = (v: GlslValue): readonly number[] => v as readonly number[];
const scalar = (v: GlslValue): number => v as number;
const assertNear = (actual: number, expected: number): void => {
  assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} differs from ${expected}`);
};

const testRefractedSampleGeometry = (): void => {
  assert.match(AUTHORED_FRAG, /safeDepth = refrDepth;\s+safeRefrUv = refrUv;/);
  assert.match(
    AUTHORED_FRAG,
    /bedWorldPos = waterScenePosition\(safeRefrUv, safeDepth, uSceneProjectionInverse\)/,
  );
  assert.match(AUTHORED_FRAG, /waterOpticalDepths\(vWorldPos, bedWorldPos\)/);
  assert.match(AUTHORED_FRAG, /ashfoxWaterSunCaustics\(bedWorldPos, vWorldPos\.y,/);
  assert.match(
    AUTHORED_FRAG,
    /#ifndef USE_REVERSED_DEPTH_BUFFER\s+depth = depth \* 2.0 - 1.0;\s+#endif/,
  );
  assert.match(AUTHORED_FRAG, /projectionInverse \* vec4\(uv \* 2.0 - 1.0, depth, 1.0\)/);
  for (const reversed of [true, false]) {
    const view = new PerspectiveCamera(60, 1, 0.25, 7400);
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
      const z = new Vector3(0, 0, -distance).applyMatrix4(view.projectionMatrix).z;
      const depth = reversed ? z : z * 0.5 + 0.5;
      const pos = new Vector3(0, 0, reversed ? depth : depth * 2 - 1).applyMatrix4(
        view.projectionMatrixInverse,
      );
      assertNear(-pos.z / distance, 1);
    }
  }

  const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
  camera.position.set(-3, 7, 8);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const surface = new Vector3(7, 0, 0);
  const screen = surface.clone().project(camera);
  const surfaceZ = -surface.clone().applyMatrix4(camera.matrixWorldInverse).z;
  assert.ok(screen.x > 0.35, 'surface point is off-axis');
  const worldAtSample = (x: number, y: number, z: number): Vector3 => {
    const ndcDepth = new Vector3(0, 0, -z).applyMatrix4(camera.projectionMatrix).z;
    return new Vector3(x, y, ndcDepth).unproject(camera);
  };

  assert.match(AUTHORED_FRAG, /ashfoxWaterFoam\(vertDepthM,/);
  // Vertical depth is pitch-invariant (surface.y - bed.y) while view-space depth varies with pitch.
  const shallowBed = new Vector3(7, -0.25, 0);
  const pitches: number[] = [];
  for (const camY of [2, 12]) {
    const camP = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    camP.position.set(-3, camY, 8);
    camP.lookAt(surface);
    camP.updateMatrixWorld();
    const [viewPath, vertDepth] = vec(
      evaluateKernel(FRAG_KERNEL_SRC, 'waterOpticalDepths', [
        surface.toArray(),
        shallowBed.toArray(),
      ]),
    );
    assertNear(vertDepth!, 0.25);
    pitches.push(viewPath!);
  }
  assertNear(pitches[0]!, pitches[1]!);
  for (const [localDepth, refractedDepth] of [
    [0.04, 5],
    [5, 0.04],
  ] as const) {
    const thickness = (localDepth * camera.position.distanceTo(surface)) / surfaceZ;
    const [px, py] = vec(
      evaluateKernel(KERNEL_SRC, 'ashfoxWaterRefractOffset', [
        [0.5, 0.7, -0.3],
        thickness,
        0.8,
        24,
      ]),
    );
    assert.ok(Math.hypot(px!, py!) > 0.3, 'nonzero displacement can cross a depth edge');
    const bed = worldAtSample(
      screen.x + (2 * px!) / 1920,
      screen.y + (2 * py!) / 1080,
      surfaceZ + refractedDepth,
    );
    const sameRayBed = worldAtSample(screen.x, screen.y, surfaceZ + refractedDepth);
    assert.ok(bed.distanceTo(sameRayBed) > 0.001, 'the selected sample belongs to a different ray');
    const [viewPath, verticalDepth] = vec(
      evaluateKernel(FRAG_KERNEL_SRC, 'waterOpticalDepths', [surface.toArray(), bed.toArray()]),
    );
    assertNear(viewPath!, surface.distanceTo(bed));
    assertNear(verticalDepth!, surface.y - bed.y);
    assert.ok(viewPath! > refractedDepth, 'off-axis path exceeds camera-space depth difference');

    const contactFoam = scalar(
      evaluateKernel(KERNEL_SRC, 'ashfoxWaterFoam', [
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
      'foam follows the unrefracted side of the edge',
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
    evaluateKernel(KERNEL_SRC, 'ashfoxWaterSunCaustics', [...sample, [0, 0, 0], 2]),
  );
  const caustics = vec(evaluateKernel(KERNEL_SRC, 'ashfoxWaterSunCaustics', [...sample, ext, 2]));
  const combined = vec(
    evaluateKernel(FRAG_KERNEL_SRC, 'waterBedCausticLight', [caustics, irradiance, ext, viewPath]),
  );
  assert.ok(pattern[0]! > 0);
  for (const [index, coeff] of ext.entries()) {
    assertNear(
      combined[index]!,
      pattern[index]! * irradiance[index]! * Math.exp(-coeff * (sunPath + viewPath)),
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
    vec(evaluateKernel(FRAG_KERNEL_SRC, 'waterOpticalDepths', [surface, sceneSample]))[1],
    0,
  );
  assert.match(AUTHORED_FRAG, /uwRays = waterUnderwaterRays\(worldXZ, t, L\.y, .* godRayGain\)/);
  assert.match(AUTHORED_FRAG, /uwSurfCol = .*sunIrrad \* uwRays/);
  const rays = (sunY: number, clearSky: number, strength: number) =>
    scalar(
      evaluateKernel(FRAG_KERNEL_SRC, 'waterUnderwaterRays', [[1, 1], 1, sunY, clearSky, strength]),
    );
  assert.ok(rays(0.8, 1, 1) > 0, 'direct sunlight is visible in the upward view without a bed');
  assertNear(rays(0.8, 1, 2), rays(0.8, 1, 1) * 2);
  assert.equal(rays(0.8, 1, 0), 0);
  assert.equal(rays(-0.1, 1, 1), 0);
  assert.equal(rays(0.8, 0, 1), 0);
};

testRefractedSampleGeometry();
testCausticLightPaths();
testUpwardUnderwaterRays();
console.log('wateropticsv2paths tests ok');
