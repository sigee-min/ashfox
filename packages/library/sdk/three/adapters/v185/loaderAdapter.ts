import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import type { AshfoxGltfLoaderLike, ThreeLoaderBridge } from '../../core/adapter';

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

/** r185 `GLTFLoader` + `MeshoptDecoder` wiring. */
export const THREE_V185_LOADER: ThreeLoaderBridge = Object.freeze({
  createGltfLoader: (): AshfoxGltfLoaderLike => new GLTFLoader(),
  attachMeshopt(loader: AshfoxGltfLoaderLike, allowWorkers = true): void {
    if (allowWorkers) initMeshoptWorkers();
    if (meshoptDecoder) loader.setMeshoptDecoder?.(meshoptDecoder);
  },
});
