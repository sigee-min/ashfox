import assert from 'node:assert/strict';
import path from 'node:path';
import * as THREE from 'three';
import '../../../../packages/library/sdk/three/adapters/v185';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WorldSsr } from '../../../../packages/library/sdk/three/core/worldSsr';
import { generateRuntimeSdk } from '../../src';
import { checkSsrPacking, checkSsrResources } from '../support/ssr';
import {
  emitGlslCore,
  gf,
  gv,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
} from '../support/chromeHarness';
import { registerTest } from '../support/pending';

// 1. Pure data: SSR quality-tier budgets, packing/resource contracts, and camera projection binding.
{
  const runtime = generateRuntimeSdk('godot')[0]!.content;
  const emitted = (name: string): string =>
    JSON.parse(
      runtime
        .split('\n')
        .find((l) => l.startsWith('const ' + name + ' := '))!
        .split(' := ')
        .slice(1)
        .join(' := '),
    );
  checkSsrResources(runtime.split('class WaterSsr extends CompositorEffect:')[1]!);
  checkSsrPacking(runtime, emitted);
  const tiers: typeof LOOK_QUALITY_TIERS = JSON.parse(
    runtime
      .split('\n')
      .find((l) => l.startsWith('const LOOK_QUALITY_TIERS := '))!
      .slice('const LOOK_QUALITY_TIERS := '.length),
  );
  for (const [tier, scale, iterations, refine, levels] of [
    ['ultra', 0.5, 48, 4, 5],
    ['high', 0.5, 28, 3, 5],
    ['balanced', 0.25, 12, 2, 3],
    ['mobile', 0, 0, 0, 0],
  ] as const) {
    const spec = tiers[tier];
    assert.deepEqual(spec, LOOK_QUALITY_TIERS[tier]);
    assert.deepEqual(
      [spec.ssrScale, spec.ssrMaxIterations, spec.ssrRefineSteps, spec.ssrHizLevels],
      [scale, iterations, refine, levels],
    );
    for (const [width, height] of [
      [1920, 1080],
      [1919, 1079],
      [1, 1],
    ] as const) {
      let [w, h, rows, passes] = [width as number, height as number, 0, 0];
      while (passes < spec.ssrHizLevels) {
        w = Math.ceil(w / 2);
        h = Math.ceil(h / 2);
        rows += h;
        passes++;
        if (w === 1 && h === 1) break;
      }
      const pixels =
        scale === 0
          ? 0
          : Math.max(1, Math.floor(width * spec.ssrScale)) *
            Math.max(1, Math.floor(height * spec.ssrScale));
      const bytes = 4 * Math.ceil(width / 2) * rows + 8 * pixels;
      assert.ok(bytes <= { ultra: 8200000, high: 8200000, balanced: 4700000, mobile: 0 }[tier]);
      assert.ok(
        pixels * spec.ssrMaxIterations <=
          { ultra: 24883200, high: 14515200, balanced: 1555200, mobile: 0 }[tier],
      );
    }
  }
  const scene = new THREE.Scene();
  const pass = new WorldSsr(LOOK_QUALITY_TIERS.high);
  const source = new THREE.WebGLRenderTarget(64, 64);
  pass.setSize(64, 64);
  for (const camera of [new THREE.PerspectiveCamera(), new THREE.OrthographicCamera()]) {
    let traces = 0;
    pass.render(
      (material) => {
        if (material.name !== 'AshfoxSsr') return;
        traces++;
        assert.equal(material.uniforms.uInverse!.value, camera.projectionMatrixInverse);
      },
      scene,
      camera,
      source,
    );
    assert.equal(traces, 1);
  }
  source.dispose();
  pass.dispose();
}

// 2. Real Chrome WebGL2 execution of ssr.core.glsl kernels + real WorldSsr/bindReceiverMask render.
const BROWSER_SSR = `
import * as THREE from 'three';
import '../../../../packages/library/sdk/three/adapters/v185';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WorldSsr, bindReceiverMask, setReceiverPass } from '../../../../packages/library/sdk/three/core/worldSsr';

export async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: false });
  renderer.setSize(64, 64);
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, p, v, f) => {
    throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || ''));
  };
  const scene = new THREE.Scene();
  // Verify bindReceiverMask alpha blending state on real renderer render calls.
  const opaqueMat = new THREE.MeshBasicMaterial({ color: 0xff0000, transparent: false });
  const transMat = new THREE.MeshBasicMaterial({ color: 0x00ff00, transparent: true, opacity: 0.5 });
  bindReceiverMask(opaqueMat);
  bindReceiverMask(transMat);
  const box = new THREE.Mesh(new THREE.BoxGeometry(), opaqueMat);
  const pane = new THREE.Mesh(new THREE.PlaneGeometry(), transMat);
  pane.position.z = -1;
  scene.add(box, pane);
  const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
  cam.position.set(0, 0, 3);
  const rt = new THREE.WebGLRenderTarget(64, 64, {
    type: THREE.HalfFloatType,
    depthTexture: new THREE.DepthTexture(64, 64),
  });
  setReceiverPass(scene, true);
  renderer.setRenderTarget(rt);
  renderer.render(scene, cam);
  const receiverPassState = {
    opaqueSrcAlpha: opaqueMat.blendSrcAlpha,
    opaqueDstAlpha: opaqueMat.blendDstAlpha,
    transDstAlpha: transMat.blendDstAlpha,
  };
  setReceiverPass(scene, false);
  renderer.render(scene, cam);
  const normalPassBlending = opaqueMat.blending;

  // Execute real WorldSsr Hi-Z + trace passes on WebGL2 with zero GL errors.
  const ssr = new WorldSsr(LOOK_QUALITY_TIERS.high);
  ssr.setSize(64, 64);
  const tri = new THREE.BufferGeometry();
  tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  tri.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
  const quad = new THREE.Mesh(tri);
  const postScene = new THREE.Scene();
  postScene.add(quad);
  const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  let passesRun = 0;
  const reflectionTex = ssr.render(
    (material, target) => {
      quad.material = material;
      renderer.setRenderTarget(target);
      renderer.render(postScene, postCam);
      passesRun++;
    },
    scene,
    cam,
    rt,
  );
  const glErr = renderer.getContext().getError();
  renderer.setRenderTarget(null);
  ssr.dispose(); rt.dispose(); tri.dispose();
  box.geometry.dispose(); pane.geometry.dispose(); opaqueMat.dispose(); transMat.dispose();
  renderer.dispose();
  return {
    receiverPassState,
    normalPassBlending,
    passesRun,
    hasReflectionTex: reflectionTex instanceof THREE.Texture,
    glErr,
  };
}
`;

const runSsrWebgl = async (): Promise<void> => {
  const ssrProbes = [
    `vec4(ashfoxSsrReceiverWeight(0.5, 1.0), ashfoxSsrReceiverWeight(0.08, 1.0), ashfoxSsrReceiverWeight(0.35, 1.0), ashfoxSsrReceiverWeight(0.08, -1.0))`,
    `vec4(ashfoxSsrFresnel(0.0), ashfoxSsrFresnel(1.0), ashfoxSsrConfidence(vec2(0.0, 0.5), 0.0, 10.0, 1.0), ashfoxSsrConfidence(vec2(0.5, 0.5), 0.0, 10.0, 1.0))`,
    `vec4(ashfoxSsrConfidence(vec2(0.08, 0.5), 0.06, 10.0, 0.125), ashfoxSsrConfidence(vec2(0.1, 0.0), 0.0, 2.0, 1.0), ashfoxSsrConfidence(vec2(0.2, 0.3), -0.04, 1.0, 1.0), ashfoxSsrConfidence(vec2(0.5, 0.5), 0.0, 1.0, -1.0))`,
    `vec4(ashfoxSsrViewRay(vec3(0.0, -4.0, -3.0), 0.0), 0.0)`,
    `vec4(ashfoxSsrViewRay(vec3(0.0, 4.0, -3.0), 1.0), 0.0)`,
  ];
  // Edge confidence monotonicity sweep across 64 pixels in WebGL2.
  const sweepStart = ssrProbes.length;
  for (let i = 0; i <= 16; i++) {
    ssrProbes.push(
      `vec4(ashfoxSsrConfidence(vec2(${gf(i * 0.01)}, 0.5), 0.0, 10.0, 1.0), 0.0, 0.0, 1.0)`,
    );
  }
  const ssrMathGlsl = emitGlslCore('ssr').split('// @section trace')[0]!;
  const [rows] = await runWebgl2Probes([
    {
      label: 'ssr-core',
      glsl: ssrMathGlsl,
      main: probeSwitch(ssrProbes),
      count: ssrProbes.length,
    },
  ]);
  assert.equal(rows![0]![0], 0, 'rough=0.5 rejected');
  assert.ok(rows![0]![1] > 0 && rows![0]![2] > 0, 'smooth upward surfaces accepted');
  assert.equal(rows![0]![3], 0, 'downward surface rejected');
  assert.ok(Math.abs(rows![1]![0] - 1) < 1e-5 && Math.abs(rows![1]![1] - 0.04) < 1e-5);
  assert.equal(rows![1]![2], 0);
  assert.equal(rows![1]![3], 1);
  assert.ok(Math.abs(rows![2]![0] - 0.125) < 1e-4);
  assert.equal(rows![2]![1], 0);
  assert.ok(Math.abs(rows![2]![2] - 0.5) < 1e-4);
  assert.equal(rows![2]![3], 0);
  assert.ok(Math.abs(rows![3]![1] + 0.8) < 1e-5 && Math.abs(rows![3]![2] + 0.6) < 1e-5);
  assert.deepEqual(rows![4]!.slice(0, 3), [0, 0, -1]);
  let prev = 0;
  for (let i = 0; i <= 16; i++) {
    const cur = rows![sweepStart + i]![0];
    assert.ok(cur >= prev - 1e-6, `confidence monotonic at step ${i}`);
    prev = cur;
  }

  const res = await runBrowserModule<{
    receiverPassState: {
      opaqueSrcAlpha: number;
      opaqueDstAlpha: number;
      transDstAlpha: number;
    };
    normalPassBlending: number;
    passesRun: number;
    hasReflectionTex: boolean;
    glErr: number;
  }>(BROWSER_SSR, undefined, path.resolve(__dirname, '../support'));
  assert.equal(res.glErr, 0, 'zero WebGL2 errors during real WorldSsr Hi-Z + trace');
  assert.equal(res.passesRun, LOOK_QUALITY_TIERS.high.ssrHizLevels + 1);
  assert.equal(res.hasReflectionTex, true);
  assert.equal(res.receiverPassState.opaqueSrcAlpha, THREE.ZeroFactor);
  assert.equal(res.receiverPassState.opaqueDstAlpha, THREE.ZeroFactor);
  assert.equal(res.receiverPassState.transDstAlpha, THREE.OneMinusSrcAlphaFactor);
  assert.equal(res.normalPassBlending, THREE.NormalBlending);
  console.log('worldssr: tier budgets + real WebGL2 ssr.core & WorldSsr pipeline verified');
};

registerTest(runSsrWebgl());
