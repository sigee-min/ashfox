import type { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { THREE_V185_ADAPTER } from '../../../packages/library/sdk/three/adapters/v185';

export const attachMeshoptDecoder = async (loader: GLTFLoader): Promise<GLTFLoader> => {
  // Chrome exposes Worker on the observer's about:blank page, but its CSP blocks
  // Meshopt's blob workers asynchronously, leaving queued decodes unresolved.
  const allowWorkers = globalThis.location?.href !== 'about:blank';
  THREE_V185_ADAPTER.loader.attachMeshopt(loader, allowWorkers);
  await loader.meshoptDecoder?.ready;
  return loader;
};
