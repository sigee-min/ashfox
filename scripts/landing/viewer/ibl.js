import * as THREE from 'three';
import {
  applyStudioEnvironment,
  configureStudioRendererTone,
} from '../../../packages/render-core/src/viewportEnvironment.ts';

export const configureStudioRenderer = (renderer) => {
  configureStudioRendererTone(renderer);
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
};

/** Landing reflections come from the same studio IBL bake as CLI captures and the dev viewer. */
export const createStudioIbl = (renderer, scene) => {
  let envRT = null;

  const bake = () => {
    envRT?.dispose();
    envRT = applyStudioEnvironment(renderer, scene);
    return envRT.texture;
  };

  bake();

  return {
    rebake: bake,
    dispose: () => {
      if (scene.environment === envRT?.texture) {
        scene.environment = null;
      }
      envRT?.dispose();
      envRT = null;
    },
  };
};
