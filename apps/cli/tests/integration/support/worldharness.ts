import * as THREE from 'three';
import type { WorldObservationPayload } from '@ashfox/render-core/observation/contract';
import { createRainStreaks } from '../../../../../packages/render-core/src/worldLook';
import { ObservationOutput } from '../../../../../packages/render-core/src/worldOutput';
import { WorldObservationRenderer } from '../../../../../packages/render-core/src/worldRender';
import { auditWorldAtlas } from './worldatlasaudit';

export { auditLifeShadow } from './worldlifeshadow';

let renderer: WorldObservationRenderer | undefined;

/** Browser capture harness wrapping the canonical WorldObservationRenderer seam. */
export const renderWorldObservation = async (
  payload: WorldObservationPayload,
  width: number,
  height: number,
  withoutLife = false,
  atlasAudit = false,
): Promise<{ readonly mime: 'image/png'; readonly data: string }> => {
  renderer ??= new WorldObservationRenderer(width, height);
  if (!withoutLife && !atlasAudit) return renderer.capture(payload, width, height);
  return renderer.capture(payload, width, height, {
    onPrepared: ({ worldRoot, lifeGroup }) => {
      if (withoutLife) lifeGroup.visible = false;
      if (atlasAudit) auditWorldAtlas(worldRoot);
    },
  });
};

/**
 * Compares a fogged transparent rainy draw through ObservationOutput against a native-sRGB
 * WebGLRenderer draw so fog_fragment and colorspace_fragment stay in the same color space.
 */
export const verifyFoggedRainTransparentSrgb = (): {
  readonly foregroundPixels: number;
  readonly fogShiftMax: number;
  readonly maxChannelDelta: number;
} => {
  const width = 96;
  const height = 64;
  const canvas = document.createElement('canvas');
  const glRenderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
    alpha: true,
  });
  glRenderer.outputColorSpace = THREE.SRGBColorSpace;
  glRenderer.setPixelRatio(1);
  glRenderer.setSize(width, height, false);
  glRenderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(46, width / height, 0.1, 100);
  camera.position.set(40, 32, 64);
  camera.lookAt(0, 4, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();

  const material = new THREE.LineBasicMaterial({
    color: 0xd8e4f0,
    transparent: true,
    depthWrite: false,
  });
  const rain = createRainStreaks(camera, 0.85, 5, material);
  if (!rain) throw new Error('expected rain streaks');
  scene.add(rain);

  const readPixels = (): Uint8Array => {
    const out = new Uint8Array(width * height * 4);
    const gl = glRenderer.getContext();
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return out;
  };

  try {
    glRenderer.render(scene, camera);
    const unfogged = readPixels();

    scene.fog = new THREE.FogExp2(0x7c98b8, 0.08);
    glRenderer.render(scene, camera);
    const nativeSrgb = readPixels();

    const output = new ObservationOutput();
    output.bindRoot(scene);
    output.renderTransparent(glRenderer, scene, camera);
    const observed = readPixels();

    let foregroundPixels = 0;
    let fogShiftMax = 0;
    let maxChannelDelta = 0;
    for (let i = 0; i < nativeSrgb.length; i += 4) {
      if (nativeSrgb[i + 3]! > 0) foregroundPixels++;
      for (let c = 0; c < 4; c++) {
        fogShiftMax = Math.max(fogShiftMax, Math.abs(nativeSrgb[i + c]! - unfogged[i + c]!));
        maxChannelDelta = Math.max(
          maxChannelDelta,
          Math.abs(observed[i + c]! - nativeSrgb[i + c]!),
        );
      }
    }
    return { foregroundPixels, fogShiftMax, maxChannelDelta };
  } finally {
    rain.geometry.dispose();
    material.dispose();
    glRenderer.dispose();
  }
};
