import assert from 'node:assert/strict';
import path from 'node:path';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

// 1. Pure data: per-tier quality specs.
{
  for (const [tier, msaa, csmCascades, cloudLayers, waterCaustics] of [
    ['ultra', 4, 4, 3, 2],
    ['high', 4, 3, 2, 2],
    ['balanced', 2, 2, 2, 1],
    ['mobile', 0, 1, 1, 1],
  ] as [LookQualityTier, number, number, number, number][]) {
    const spec = LOOK_QUALITY_TIERS[tier];
    assert.deepEqual(
      [spec.msaaSamples, spec.csmCascades, spec.cloudLayers, spec.waterCausticOctaves],
      [msaa, csmCascades, cloudLayers, waterCaustics],
    );
  }
}

// 2. Real Chrome WebGL2 execution: direct Three.js sky rendering across all quality modes.
const BROWSER_SKY = `
import * as THREE from 'three';
import { renderSky, skyModes } from './skypixels';

${THREE_TEST_PRELUDE}
export async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(32, 24);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  failOnShaderError(renderer);
  const gl = renderer.getContext();
  const skyPixels: Record<string, number[]> = {};
  for (const mode of skyModes) {
    const scene = new THREE.Scene();
    renderSky(scene, renderer, mode);
    const px = new Uint8Array(4);
    gl.readPixels(16, 12, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    skyPixels[mode] = [...px];
  }
  const glErr = gl.getError();
  renderer.dispose();
  return { skyPixels, glErr };
}
`;

// 3. Real Chrome WebGL2 execution: AshfoxPostGraph auto-exposure + TAA + UI isolation.
const BROWSER_CAMERA_OPTICS = `
import * as THREE from 'three';
import { AshfoxPostGraph } from './packages/library/sdk/three/adapters/v185';

${THREE_TEST_PRELUDE}
export async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(64, 64, false);
  failOnShaderError(renderer);
  const gl = renderer.getContext();
  const graph = new AshfoxPostGraph(renderer, 'high');
  const cam = new THREE.PerspectiveCamera(50, 1, 0.25, 100);
  cam.position.set(0, 1, 4);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  const savedProj = [...cam.projectionMatrix.elements];
  const scene = new THREE.Scene();
  const box = new THREE.Mesh(
    new THREE.BoxGeometry(4, 4, 1),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.02, 0.02, 0.02) }),
  );
  scene.add(box);
  const ui = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(50, 50, 50) }),
  );
  ui.position.set(0, 0, 2);
  ui.userData.ashfoxUi = true;
  scene.add(ui);

  // Dark scene metered with bright UI excluded: EV must stay positive (bright UI ignored).
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 0.5, cameraCut: true, worldKey: 'w1' });
  const darkState = graph.readExposureState();
  const projAfter = [...cam.projectionMatrix.elements];
  const stats1 = graph.getStats();

  // Bright scene step: EV drops faster toward bright than inverse direction.
  (box.material as THREE.MeshBasicMaterial).color.setRGB(4, 4, 4);
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 0.5, worldKey: 'w1' });
  const brightStep = graph.readExposureState();
  const stats2 = graph.getStats();

  // World change resets temporal history.
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 1 / 60, worldKey: 'w2' });
  const stats3 = graph.getStats();

  const glErr = gl.getError();
  graph.dispose();
  renderer.dispose();
  return { darkState, brightStep, savedProj, projAfter, stats1, stats2, stats3, glErr };
}
`;

const runSkyWebgl = async (): Promise<void> => {
  const report = await runBrowserModule<{
    skyPixels: Record<string, number[]>;
    glErr: number;
  }>(BROWSER_SKY, undefined, path.resolve(__dirname, '../support'));
  assert.equal(report.glErr, 0, 'zero WebGL2 errors during direct sky render');
  for (const [mode, px] of Object.entries(report.skyPixels)) {
    assert.equal(px[3], 255, `sky mode ${mode} opaque`);
    assert.ok(px[0]! + px[1]! + px[2]! > 30, `sky mode ${mode} non-black`);
  }
  const optics = await runBrowserModule<{
    darkState: { adaptedEv: number; targetEv: number } | null;
    brightStep: { adaptedEv: number; targetEv: number } | null;
    savedProj: number[];
    projAfter: number[];
    stats1: {
      jitterIndex: number;
      jitterFrames: number;
      historyResets: number;
      taaActive: boolean;
    };
    stats2: { jitterIndex: number; historyResets: number };
    stats3: { historyResets: number };
    glErr: number;
  }>(BROWSER_CAMERA_OPTICS);
  assert.equal(optics.glErr, 0, 'zero WebGL2 errors during post camera optics');
  assert.ok(
    optics.darkState && optics.darkState.adaptedEv > 1.5,
    'bright UI excluded from dark metering',
  );
  assert.ok(
    optics.brightStep && optics.brightStep.adaptedEv < optics.darkState!.adaptedEv,
    'adapts down on bright scene',
  );
  assert.deepEqual(optics.projAfter, optics.savedProj, 'camera projection restored unjittered');
  assert.equal(optics.stats1.taaActive, true);
  assert.equal(optics.stats1.jitterFrames, 16);
  assert.equal(optics.stats2.jitterIndex, 1);
  assert.ok(
    optics.stats3.historyResets > optics.stats2.historyResets,
    'world change resets history',
  );
  console.log('worldpostfx: quality specs + direct WebGL2 sky + auto-exposure/TAA verified');
};

registerTest(runSkyWebgl());
