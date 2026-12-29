/** Web observation and preview operations. Native registration belongs to the SDK. */
import * as THREE from 'three';
import type { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { LookQualityTier, ResolvedLook } from '../spec/look';
import { atmosphereFromLook, deriveTimeStages } from '../spec/lookAtmosphere';
import {
  THREE_V185_ADAPTER,
  studioSkyKeys,
  computeWorldFrustumPlanes,
  createAshfoxRuntime,
  setWorldCamera,
  setWorldQuality,
} from './adapters/v185';

export const observation = {
  computeWorldFrustumPlanes,
  createAshfoxRuntime,
  setWorldCamera,
  setWorldQuality,
};
export { computeWorldFrustumPlanes, createAshfoxRuntime, setWorldCamera };
export {
  AshfoxPostGraph,
  alignEquipNodeToMount,
  animationActions,
  applyAshfoxLoop,
  applyWorldInitialLod0,
  bindChunkFloraMeshes,
  bindEffect,
  bindWorldRootPom,
  collectAnchors,
  computePlayableWorldBounds,
  computeRenderedSceneBounds,
  createAshfoxAssetFetch,
  createAshfoxWorldAtmosphere,
  createWorldWeatherController,
  isAshfoxLoopClip,
  isSharedTexture,
  isWorldWaterMesh,
  prepareAshfoxTemplate,
  prepareStudioSky,
  previewPaint,
  readAshfoxArmorMeta,
  readAshfoxRigMeta,
  registerSharedTextures,
  registerSkyBakeOwner,
  releaseFloraDepthMaterials,
  releaseSharedTextures,
  resolveSocketMount,
  sceneExposure,
  type AshfoxAerialUniforms,
  type AshfoxRegionalWorldHandle,
  type AshfoxRuntime,
  type AshfoxWorldRenderOptions,
  type AshfoxWorldStateMeta,
  type PostFrameStats,
  type PostRenderOptions,
  type WorldMetaView,
  validateEquipBinding,
  visitTierRoots,
} from './adapters/v185';
export { lampChromaticity } from './core/worldInteriorLighting';
export { createRegionalPrograms } from './core/regionalPrograms';
export { getWorldSunVisibilityPass } from './core/sunVisibility';

export const attachMeshoptDecoder = async (loader: GLTFLoader): Promise<GLTFLoader> => {
  // Chrome exposes Worker on the observer's about:blank page, but its CSP blocks
  // Meshopt's blob workers asynchronously, leaving queued decodes unresolved.
  const allowWorkers = globalThis.location?.href !== 'about:blank';
  THREE_V185_ADAPTER.loader.attachMeshopt(loader, allowWorkers);
  await loader.meshoptDecoder?.ready;
  return loader;
};

export const studioRoot = (look: ResolvedLook, quality: LookQualityTier) => {
  const root = new THREE.Group();
  // Equivalent wire records can arrive in different property orders.
  const key = JSON.stringify([quality, look], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((name) => [name, value[name]]),
        )
      : value,
  );
  studioSkyKeys.set(root, key);
  root.userData.worldMeta = {
    atmosphere: atmosphereFromLook(look),
    worldState: {
      defaultStage: look.anchorStage,
      timeStages: deriveTimeStages(look),
    },
  };
  return root;
};
