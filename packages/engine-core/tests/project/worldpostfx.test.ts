import assert from 'node:assert/strict';
import path from 'node:path';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { runBrowserModule } from '../support/chromeHarness';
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

export async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(32, 24);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, p, v, f) => {
    throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || ''));
  };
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
  console.log('worldpostfx: quality specs + direct WebGL2 sky verified');
};

registerTest(runSkyWebgl());
