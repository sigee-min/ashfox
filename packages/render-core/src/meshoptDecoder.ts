import type { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { THREE_V185_ADAPTER } from '../../../packages/library/sdk/three/adapters/v185';

export const attachMeshoptDecoder = async (loader: GLTFLoader): Promise<GLTFLoader> => {
  THREE_V185_ADAPTER.loader.attachMeshopt(loader);
  await loader.meshoptDecoder?.ready;
  return loader;
};
