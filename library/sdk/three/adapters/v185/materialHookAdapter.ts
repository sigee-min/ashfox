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
  createPmrem: (renderer: THREE.WebGLRenderer) => new THREE.PMREMGenerator(renderer),
  createCsm: (params: ConstructorParameters<typeof CSM>[0]) => new CSM(params),
  createArrayTexture,
});
