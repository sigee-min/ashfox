import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { WORLD_AMBIENCE_TUNING } from '../../../../packages/library/sdk/spec/ambience';
import {
  readCameraOverrides,
  readResolvedCamera,
} from '../../../../packages/library/sdk/spec/camera';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { generateRuntimeSdk } from '../../src';
import {
  emitGlslCore,
  gf,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
} from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { testCamera } from '../support/worldatmo';

// 1. Pure data: camera schema precision/rejection bounds, tier DoF/meter budgets, ambience/stops parity.
{
  const runtime = generateRuntimeSdk('godot', []).find(
    (f) => f.fileName === 'ashfox_runtime.gd',
  )!.content;
  assert.deepEqual(
    JSON.parse(runtime.match(/^const WORLD_AMBIENCE_TUNING := (.*)$/m)![1]!),
    WORLD_AMBIENCE_TUNING,
  );
  assert.deepEqual(
    JSON.parse(runtime.match(/^const LOOK_QUALITY_TIERS := (.*)$/m)![1]!),
    LOOK_QUALITY_TIERS,
  );
  const probe = fs.readFileSync(path.resolve(__dirname, '../support/viewprobe.gd'), 'utf8');
  const browser = fs.readFileSync(path.resolve(__dirname, '../support/ambrender.js'), 'utf8');
  assert.deepEqual(
    JSON.parse(probe.match(/^const STOPS := (\[[^\]]+\])/m)![1]!),
    JSON.parse(browser.match(/^const stops = (.*);$/m)![1]!),
  );

  const { camera } = testCamera(0, { focus: 'distance', aperture: 2 });
  const max = new Float32Array(new Uint32Array([0x7f7fffff]).buffer)[0]!;
  for (const aperture of [2 ** -64, 2, max]) {
    assert.equal(readCameraOverrides({ aperture }).aperture, aperture);
    for (const distance of [2 ** -149, 4, max / 2, max]) {
      assert.equal(readCameraOverrides({ distance }).distance, distance);
      const lens = readResolvedCamera({ ...camera, distance, aperture });
      assert.ok(Number.isFinite(lens.distance) && Number.isFinite(lens.aperture));
    }
  }
  for (const [field, values] of Object.entries({
    aperture: [2 ** -150, 1e-38, 2 ** -65, max * (1 + Number.EPSILON), 1e40],
    distance: [2 ** -150, max * (1 + Number.EPSILON), 1e40],
    maxCocPx: [1e-50, 2 ** -149, 2 ** -116],
  })) {
    for (const value of values) {
      const patch = { [field === 'maxCocPx' ? 'max_coc_px' : field]: value };
      assert.throws(() => readResolvedCamera({ ...camera, [field]: value }), new RegExp(field));
      assert.throws(() => readCameraOverrides(patch), new RegExp(field));
    }
  }
  assert.throws(
    () =>
      readResolvedCamera({
        ...camera,
        exposure: {
          ...camera.exposure,
          targetEv: camera.exposure.targetEv + 1e-13,
        },
      }),
    /targetEv/,
  );
  for (const base of [1024, -122.26, 122.76]) {
    assert.throws(
      () =>
        testCamera(base, {
          preset: 'portrait_subject',
          ev_compensation: 0.25,
          exposure_mode: 'auto',
        }),
      /targetEv/,
    );
  }

  for (const tier of Object.values(LOOK_QUALITY_TIERS)) {
    for (const [w, h] of [
      [1920, 1080],
      [2560, 1440],
    ] as const) {
      const pixels =
        Math.max(1, Math.floor(w * tier.dofScale)) * Math.max(1, Math.floor(h * tier.dofScale));
      const groups = Math.ceil(
        (Math.floor(w * tier.exposureMeterScale) * Math.floor(h * tier.exposureMeterScale)) / 64,
      );
      assert.ok(pixels * 32 + 16 + 8 * groups <= 32 * 1024 ** 2);
      assert.ok(groups <= 225);
      assert.ok(pixels * tier.dofTaps <= 45_000_000);
    }
  }
}

// 2. Real Chrome WebGL2 execution: camera.core.glsl kernels + real WebGL2 auto/manual exposure & DoF render.
const BROWSER_CAMERA = `
import * as THREE from 'three';
import { createAshfoxWorldPost } from '../../../../packages/library/sdk/three/adapters/v185';

function centerLuma(renderer: THREE.WebGLRenderer, w: number, h: number): number {
  const gl = renderer.getContext();
  const px = new Uint8Array(4);
  gl.readPixels(Math.floor(w / 2), Math.floor(h / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return 0.2126 * px[0]! + 0.7152 * px[1]! + 0.0722 * px[2]!;
}

export async function run(arg: { autoIntent: any; manualIntent: any }) {
  const { autoIntent, manualIntent } = arg;
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(64, 48);
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, p, v, f) => {
    throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || ''));
  };
  const gl = renderer.getContext();

  // Auto-exposure + DoF renders across all 4 tiers with zero WebGL2 errors.
  const cam = new THREE.PerspectiveCamera(38, 64 / 48, 0.25, 200);
  cam.updateMatrixWorld();
  const subject = new THREE.Vector3(0.5, 0, -4);
  const wallMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(4, 4, 4) });
  const scene = new THREE.Scene();
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(12, 12), wallMat);
  wall.position.z = -4;
  scene.add(wall);

  const tierErrors: Record<string, number> = {};
  for (const quality of ['mobile', 'balanced', 'high', 'ultra'] as const) {
    const post = createAshfoxWorldPost(renderer, scene, { quality, camera: autoIntent });
    post.setEnabled(true);
    post.render(cam, 1 / 60, subject);
    post.render(cam, 1 / 60, subject);
    tierErrors[quality] = gl.getError();
    post.dispose();
  }

  // Bright scene vs dark scene: auto exposure adapts brightness across frames.
  const adaptPost = createAshfoxWorldPost(renderer, scene, { quality: 'balanced', camera: autoIntent });
  adaptPost.setEnabled(true);
  wallMat.color.setRGB(1.2, 1.2, 1.2);
  adaptPost.render(cam, 1 / 60, subject);
  const brightFrame0 = centerLuma(renderer, 64, 48);
  for (let i = 0; i < 40; i++) adaptPost.render(cam, 0.1, subject);
  const brightAdapted = centerLuma(renderer, 64, 48);
  wallMat.color.setRGB(0.08, 0.08, 0.08);
  adaptPost.render(cam, 1 / 60, subject);
  const darkFrame0 = centerLuma(renderer, 64, 48);
  for (let i = 0; i < 40; i++) adaptPost.render(cam, 0.1, subject);
  const darkAdapted = centerLuma(renderer, 64, 48);
  adaptPost.dispose();

  // Manual exposure renders cleanly.
  const manualPost = createAshfoxWorldPost(renderer, scene, { quality: 'mobile', camera: manualIntent });
  manualPost.setEnabled(true);
  manualPost.render(cam, 1 / 60, subject);
  const manualErr = gl.getError();
  manualPost.dispose();

  wall.geometry.dispose(); wallMat.dispose(); renderer.dispose();
  return { tierErrors, brightFrame0, brightAdapted, darkFrame0, darkAdapted, manualErr };
}
`;

const runCameraWebgl = async (): Promise<void> => {
  const portrait = testCamera(0, { preset: 'portrait_subject' }).camera;
  const focal = 0.024 / (2 * Math.tan(THREE.MathUtils.degToRad(portrait.fov) / 2));
  const ppm = 1080 / 0.024;
  const probes = [
    `vec4(ashfoxAdaptExposure(1.0, -1.0, 3.0, 2.0, 0.25), ashfoxAdaptExposure(-1.0, 1.0, 3.0, 2.0, 0.25), ashfoxMeterWeight(vec2(0.5, 0.5), 1.0), ashfoxMeterWeight(vec2(0.0, 1.0), 1.0))`,
    `vec4(ashfoxMeterWeight(vec2(0.25, 0.75), 0.0), ashfoxCircleOfConfusion(4.0, 2.0, 0.04, 2.0, 45000.0), ashfoxCircleOfConfusion(1.0, 2.0, 0.04, 2.0, 45000.0), ashfoxCircleOfConfusion(2.0, 2.0, 0.04, 2.0, 45000.0))`,
    `vec4(ashfoxCircleOfConfusion(4.0, 4.0, ${gf(focal)}, ${gf(portrait.aperture)}, ${gf(ppm)}), ashfoxCircleOfConfusion(0.25, 4.0, ${gf(focal)}, ${gf(portrait.aperture)}, ${gf(ppm)}), ashfoxCircleOfConfusion(60.0, 4.0, ${gf(focal)}, ${gf(portrait.aperture)}, ${gf(ppm)}), ashfoxCircleOfConfusion(4.3, 4.0, ${gf(focal)}, ${gf(portrait.aperture)}, ${gf(ppm)}))`,
    `vec4(ashfoxCircleOfConfusion(1.0, 4.0, 0.04, 2.0, 45000.0) * 2.0, ashfoxCircleOfConfusion(1.0, 1e30, 0.04, 2.0, 45000.0) * 2.0, ashfoxCircleOfConfusion(1.0, 1e38, 0.04, 2.0, 45000.0) * 2.0, 1.0)`,
  ];
  const [rows] = await runWebgl2Probes([
    {
      label: 'camera-core',
      glsl: emitGlslCore('camera'),
      main: probeSwitch(probes),
      count: probes.length,
    },
  ]);
  assert.ok(Math.abs(rows![0]![0] - 0.5) < 1e-4);
  assert.ok(Math.abs(rows![0]![1] + 0.25) < 1e-4);
  assert.equal(rows![0]![2], 1);
  assert.ok(Math.abs(rows![0]![3] - 0.25) < 1e-4);
  assert.equal(rows![1]![0], 1);
  assert.ok(Math.abs(rows![1]![1] - 4.5918367) < 1e-3);
  assert.ok(Math.abs(rows![1]![2] + 9.1836735) < 1e-3);
  assert.equal(rows![1]![3], 0);
  assert.equal(rows![2]![0], 0, 'in-focus CoC = 0');
  assert.ok(rows![2]![1] < 0, 'near CoC negative');
  assert.ok(rows![2]![2] > 0, 'far CoC positive');
  assert.ok(Math.abs(rows![2]![3]) < 0.5);
  assert.ok(Math.abs(rows![3]![0] + 108 / 3.96) < 1e-2);
  // focus = 1e30 exceeds sqrt(FLT_MAX) without underflowing Metal's reciprocal (1e-38 is subnormal).
  assert.ok(Number.isFinite(rows![3]![1]) && Math.abs(rows![3]![1] + 36) < 1e-2);
  assert.ok(Number.isFinite(rows![3]![2]), '1e38 focus stays finite on both Metal and SwiftShader');

  const autoIntent = testCamera(-0.75, {
    preset: 'portrait_subject',
    ev_compensation: 0.25,
    exposure_mode: 'auto',
  }).camera;
  const manualIntent = testCamera(-0.75, {
    preset: 'portrait_subject',
    ev_compensation: 0.25,
    exposure_mode: 'manual',
  }).camera;
  const report = await runBrowserModule<{
    tierErrors: Record<string, number>;
    brightFrame0: number;
    brightAdapted: number;
    darkFrame0: number;
    darkAdapted: number;
    manualErr: number;
  }>(BROWSER_CAMERA, { autoIntent, manualIntent }, path.resolve(__dirname, '../support'));
  for (const [tier, err] of Object.entries(report.tierErrors)) {
    assert.equal(err, 0, `${tier} camera post zero GL errors`);
  }
  assert.ok(
    report.brightAdapted < report.brightFrame0 - 10,
    `auto-exposure darkens bright wall: ${report.brightFrame0} -> ${report.brightAdapted}`,
  );
  assert.ok(
    report.darkAdapted > report.darkFrame0 + 10,
    `auto-exposure brightens dark wall: ${report.darkFrame0} -> ${report.darkAdapted}`,
  );
  assert.equal(report.manualErr, 0);
  console.log('worldcamera: camera schema/budgets + real WebGL2 CoC, exposure & DoF verified');
};

registerTest(runCameraWebgl());
