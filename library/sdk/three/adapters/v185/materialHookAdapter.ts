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
 *   so bounce tint applies to direct and indirect lights, and baked block irradiance adds
 *   albedo-weighted radiance to `reflectedLight.indirectDiffuse`.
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

// Keep the lighting include available to wetness and bake hooks. Only the sun
// (first directional light or its cascades) receives relief. Capping radiance
// after the shadow lookup also respects CSM fade and the PCSS variant.
function patchTerrainSun(): void {
  const chunk = THREE.ShaderChunk.lights_fragment_begin;
  if (chunk.includes('ashfoxSunTransmission')) return;
  const start = chunk.indexOf('#if ( NUM_DIR_LIGHTS > 0 )');
  const end = chunk.indexOf('#if ( NUM_RECT_AREA_LIGHTS > 0 )', start);
  if (start < 0 || end < 0) return;
  const sun = chunk.slice(start, end).replaceAll(
    /RE_Direct\( directLight,[^;]+;/g,
    `{
#if defined(ASHFOX_POM_SHADOW_STEPS) && ASHFOX_POM_SHADOW_STEPS > 0
  if (dot(directLight.direction, directionalLights[0].direction) > 0.99999) {
    directLight.color = min(directLight.color, directionalLights[0].color * ashfoxSunTransmission);
  }
#endif
  $&
}`,
  );
  THREE.ShaderChunk.lights_fragment_begin = chunk.slice(0, start) + sun + chunk.slice(end);
}

patchTerrainSun();

function createCsm(params: ConstructorParameters<typeof CSM>[0]): CSM {
  const csm = new CSM(params);
  patchCsmLightsChunkForPcss();
  patchTerrainSun();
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
