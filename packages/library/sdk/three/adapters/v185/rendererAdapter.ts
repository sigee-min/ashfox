import * as THREE from 'three';
import type { ThreeRendererBridge } from '../../core/adapter';
import { createPointShadowRenderer } from './pointShadowFace';

/** r185 WebGL renderer bridge: point shadows and sRGB texture encoding. */
export const THREE_V185_RENDERER: ThreeRendererBridge = Object.freeze({
  createPointShadowRenderer,
  halfFloatType: THREE.HalfFloatType,
  setColorSpace(texture: THREE.Texture, srgb: boolean): void {
    texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  },
});
