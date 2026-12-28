import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import {
  bindThreeAdapter,
  type AshfoxGltfLoaderLike,
  type ThreeRuntimeAdapter,
} from '../../core/adapter';
import { paneMaterialPlugin, THREE_V185_MATERIAL_HOOKS } from './materialHookAdapter';
import { createPointShadowRenderer } from './pointShadowFace';
import { THREE_V185_SHADERS } from './shaderAdapter';

type MeshoptDecoderLike = { useWorkers?: (n: number) => void };
const meshoptDecoder = (MeshoptModule as { MeshoptDecoder?: MeshoptDecoderLike }).MeshoptDecoder;
let meshoptWorkersInitialized = false;

// Spin up the meshopt worker pool once per page, sized to half the logical cores (1..4).
function initMeshoptWorkers(): void {
  if (meshoptWorkersInitialized) return;
  if (typeof Worker === 'undefined' || typeof navigator === 'undefined') return;
  if (globalThis.location?.protocol === 'about:') return;
  meshoptWorkersInitialized = true;
  meshoptDecoder?.useWorkers?.(Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 4) >> 1)));
}

/** Three.js layer index reserved by default for water composition (`1 << 2`). */
export const ASHFOX_WATER_COMPOSITE_LAYER = 2;

const continuationLayer = 30;
export const CONTINUATION_LAYER_BIT = 1 << continuationLayer;

/** Three.js r185 Layer 3 bridge composed from the renderer, material hook, loader and GLSL adapters. */
export const THREE_V185_ADAPTER: ThreeRuntimeAdapter = Object.freeze({
  revision: 185,
  layers: Object.freeze({
    water: ASHFOX_WATER_COMPOSITE_LAYER,
    motion: 29,
    continuation: continuationLayer,
  }),
  dialect: 'glsl',
  renderer: Object.freeze({
    createPointShadowRenderer,
    halfFloatType: THREE.HalfFloatType,
    setColorSpace(texture: THREE.Texture, srgb: boolean): void {
      texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    },
  }),
  materialHooks: THREE_V185_MATERIAL_HOOKS,
  loader: Object.freeze({
    createGltfLoader: (): AshfoxGltfLoaderLike => new GLTFLoader(),
    attachMeshopt(loader: AshfoxGltfLoaderLike, allowWorkers = true): void {
      // GLTFLoader deduplicates stable plugin factories when a host reuses its loader.
      loader.register?.(paneMaterialPlugin);
      if (allowWorkers) initMeshoptWorkers();
      if (meshoptDecoder) loader.setMeshoptDecoder?.(meshoptDecoder);
    },
  }),
  shaders: THREE_V185_SHADERS,
});

bindThreeAdapter(THREE_V185_ADAPTER);
