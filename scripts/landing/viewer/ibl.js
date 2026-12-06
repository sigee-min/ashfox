import * as THREE from 'three';
import {
  applyStudioEnvironment,
  applyStudioEnvironmentTarget,
  configureStudioRendererTone,
  resetStudioEnvironmentCache,
} from '../../../packages/render-core/src/viewportEnvironment.ts';
import { isSoftwareWebGl } from '../../../packages/render-core/src/webglSoftware.ts';

export const configureStudioRenderer = (renderer) => {
  configureStudioRendererTone(renderer);
  const software = isSoftwareWebGl(renderer);
  renderer.shadowMap.type = software ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
  renderer.setPixelRatio(software ? 1 : Math.min(window.devicePixelRatio || 1, 2));
};

/** Landing reflections come from the same studio IBL bake as CLI captures and the dev viewer. */
export const createStudioIbl = (renderer, scene) => {
  let envRT = null;
  let active = false;

  const clearEnvTarget = () => {
    if (envRT && scene.environment === envRT.texture) {
      scene.environment = null;
    }
    envRT?.dispose();
    envRT = null;
  };

  const bake = () => {
    envRT?.dispose();
    envRT = applyStudioEnvironment(renderer, scene);
    return envRT.texture;
  };

  const syncDomain = (domain) => {
    if (domain === 'world') {
      active = false;
      if (envRT && scene.environment === envRT.texture) {
        scene.environment = null;
      }
      return null;
    }
    active = true;
    if (!envRT) return bake();
    applyStudioEnvironmentTarget(scene, envRT);
    return envRT.texture;
  };

  return {
    syncDomain,
    rebake: () => {
      if (!active) return null;
      resetStudioEnvironmentCache(renderer);
      return bake();
    },
    invalidate: () => {
      clearEnvTarget();
      resetStudioEnvironmentCache(renderer);
    },
    dispose: () => {
      active = false;
      clearEnvTarget();
    },
  };
};
