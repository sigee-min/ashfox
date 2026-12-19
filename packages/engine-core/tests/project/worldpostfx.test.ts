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

// 2. Real Chrome WebGL2 execution: direct Three.js sky + AshfoxPostGraph auto-exposure/TAA/UI.
const BROWSER_SKY = `
import * as THREE from 'three';
import { renderSky, skyModes } from './skypixels';
import { AshfoxPostGraph } from '../../../library/sdk/three/adapters/v185';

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
  const graph = new AshfoxPostGraph(renderer, 'high');
  const cam = new THREE.PerspectiveCamera(50, 1, 0.25, 100);
  cam.position.set(0, 1, 4); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
  const savedProj = [...cam.projectionMatrix.elements];
  const scene = new THREE.Scene();
  const box = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 1), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.02, 0.02, 0.02) }));
  const ui = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: new THREE.Color(50, 50, 50) }));
  ui.position.set(0, 0, 2); ui.userData.ashfoxUi = true;
  scene.add(box, ui);
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 0.5, cameraCut: true, worldKey: 'w1' });
  const darkEv = graph.readExposureState()?.adaptedEv ?? NaN;
  const projAfter = [...cam.projectionMatrix.elements];
  const s1 = graph.getStats();
  (box.material as THREE.MeshBasicMaterial).color.setRGB(4, 4, 4);
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 0.5, worldKey: 'w1' });
  const brightEv = graph.readExposureState()?.adaptedEv ?? NaN;
  const s2 = graph.getStats();
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 1 / 60, worldKey: 'w2' });
  const s3 = graph.getStats();
  const glErr = gl.getError();
  graph.dispose(); renderer.dispose();
  return { skyPixels, glErr, darkEv, brightEv, savedProj, projAfter, s1, s2, s3 };
}
`;

const runSkyWebgl = async (): Promise<void> => {
  const r = await runBrowserModule<{
    skyPixels: Record<string, number[]>;
    glErr: number;
    darkEv: number;
    brightEv: number;
    savedProj: number[];
    projAfter: number[];
    s1: { jitterFrames: number; taaActive: boolean };
    s2: { jitterIndex: number; historyResets: number };
    s3: { historyResets: number };
  }>(BROWSER_SKY, undefined, path.resolve(__dirname, '../support'));
  assert.equal(r.glErr, 0, 'zero WebGL2 errors during direct sky + post camera optics');
  for (const [mode, px] of Object.entries(r.skyPixels)) {
    assert.equal(px[3], 255, `sky mode ${mode} opaque`);
    assert.ok(px[0]! + px[1]! + px[2]! > 30, `sky mode ${mode} non-black`);
  }
  assert.ok(r.darkEv > 1.5 && r.brightEv < r.darkEv, 'UI excluded & adapts down on bright');
  assert.deepEqual(r.projAfter, r.savedProj, 'camera projection restored unjittered');
  assert.ok(r.s1.taaActive && r.s1.jitterFrames === 16 && r.s2.jitterIndex === 1);
  assert.ok(r.s3.historyResets > r.s2.historyResets, 'world change resets history');
  console.log('worldpostfx: quality specs + direct WebGL2 sky + auto-exposure/TAA verified');
};

registerTest(runSkyWebgl());
