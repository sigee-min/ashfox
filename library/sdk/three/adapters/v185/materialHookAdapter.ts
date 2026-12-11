import * as THREE from 'three';
import { CSM } from 'three/examples/jsm/csm/CSM.js';
import type { ThreeMaterialHookBridge, ThreeProgramHook } from '../../core/adapter';

type HookedMaterial = {
  onBeforeCompile?: THREE.Material['onBeforeCompile'];
  customProgramCacheKey?: THREE.Material['customProgramCacheKey'];
};

// A hook field present but undefined drops the own override so r185's prototype default applies.
function installProgramHook(material: THREE.Material, hook: ThreeProgramHook): void {
  const target = material as HookedMaterial;
  if ('compile' in hook) {
    if (hook.compile) target.onBeforeCompile = hook.compile;
    else delete target.onBeforeCompile;
  }
  if ('cacheKey' in hook) {
    if (hook.cacheKey) target.customProgramCacheKey = hook.cacheKey;
    else delete target.customProgramCacheKey;
  }
}

function createArrayTexture(
  data: Uint8Array,
  size: number,
  layers: number,
): THREE.DataArrayTexture {
  return new THREE.DataArrayTexture(data, size, size, layers);
}

const CSM_DIR_SHADOW_CALL =
  'getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] )';

const CSM_DIR_SHADOW_PCSS_CALL = [
  '',
  '#ifdef ASHFOX_CSM_PCSS',
  'ashfoxGetCsmShadowPcss( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] )',
  '#else',
  CSM_DIR_SHADOW_CALL,
  '#endif',
  '',
].join('\n');

/**
 * Patches r185 CSM's `lights_fragment_begin` chunk so materials defining `ASHFOX_CSM_PCSS`
 * route directional cascade lookups through `ashfoxGetCsmShadowPcss` while PCF tiers keep
 * Three's built-in `getShadow`.
 *
 * Fragment hook anchor contract (#362 / #692):
 * - CSM owns the `lights_fragment_begin` ShaderChunk expansion itself.
 * - Baked `_LIGHT_BAKE` binds through this adapter's `install()` chain at one anchor directly
 *   before `#include <lights_fragment_begin>` (`worldAtmo.ts` + `shaders/worldShadowBake.glsl`),
 *   so diffuse bounce tint applies to all direct/indirect lights and albedo-modulated block light
 *   adds to `totalEmissiveRadiance` without clobbering CSM or POM/flora anchors.
 */
function patchCsmLightsChunkForPcss(): void {
  const chunk = THREE.ShaderChunk.lights_fragment_begin;
  if (typeof chunk !== 'string' || chunk.includes('ASHFOX_CSM_PCSS')) return;
  if (!chunk.includes(CSM_DIR_SHADOW_CALL)) return;
  THREE.ShaderChunk.lights_fragment_begin = chunk.replaceAll(
    CSM_DIR_SHADOW_CALL,
    CSM_DIR_SHADOW_PCSS_CALL,
  );
}

function createCsm(params: ConstructorParameters<typeof CSM>[0]): CSM {
  const csm = new CSM(params);
  patchCsmLightsChunkForPcss();
  return csm;
}

/**
 * Capture the sky at the same 256px angular resolution as PMREM.fromScene.
 * The sky has no overlapping geometry, so neither the capture nor the final
 * filtered atlas needs a depth attachment. Keep only the filtered atlas live.
 */
function bakeSkyEnvironment(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
): THREE.WebGLRenderTarget {
  const cube = new THREE.WebGLCubeRenderTarget(256, {
    type: THREE.HalfFloatType,
    colorSpace: THREE.LinearSRGBColorSpace,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
  });
  const pmrem = new THREE.PMREMGenerator(renderer);
  try {
    new THREE.CubeCamera(0.1, 100, cube).update(renderer, scene);
    return pmrem.fromCubemap(cube.texture);
  } finally {
    pmrem.dispose();
    cube.dispose();
  }
}

/** r185 `onBeforeCompile` / `customProgramCacheKey` chaining, PMREM, CSM and array textures. */
export const THREE_V185_MATERIAL_HOOKS: ThreeMaterialHookBridge = Object.freeze({
  read: (material: THREE.Material): ThreeProgramHook => ({
    compile: material.onBeforeCompile,
    cacheKey: material.customProgramCacheKey,
  }),
  readDefaults: (): ThreeProgramHook => ({
    compile: THREE.Material.prototype.onBeforeCompile,
    cacheKey: THREE.Material.prototype.customProgramCacheKey,
  }),
  install: installProgramHook,
  bakeSkyEnvironment,
  createCsm,
  createArrayTexture,
});
