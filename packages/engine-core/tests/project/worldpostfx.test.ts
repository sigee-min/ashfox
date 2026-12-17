import assert from 'node:assert/strict';
import path from 'node:path';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { gradeShader } from '../../src/sdk/grade';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

// 1. Pure data: float3/vec3 gradeShader projection parity & per-tier quality specs.
{
  assert.equal(
    gradeShader('float3').replaceAll('float3', 'vec3'),
    gradeShader('vec3'),
    'HLSL/GLSL grade projection parity',
  );
  for (const [tier, msaa, ao, bloom, volSteps] of [
    ['ultra', 4, 0.5, 5, 24],
    ['high', 4, 0.5, 3, 24],
    ['balanced', 2, 0.25, 3, 12],
    ['mobile', 0, 0, 2, 0],
  ] as [LookQualityTier, number, number, number, number][]) {
    const spec = LOOK_QUALITY_TIERS[tier];
    assert.deepEqual(
      [spec.msaaSamples, spec.gtaoScale, spec.bloomMips, spec.volumetricSteps],
      [msaa, ao, bloom, volSteps],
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
  console.log('worldpostfx: gradeShader parity + quality specs + direct WebGL2 sky verified');
};

registerTest(runSkyWebgl());
