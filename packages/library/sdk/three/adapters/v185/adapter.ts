import { bindThreeAdapter, type ThreeRuntimeAdapter } from '../../core/adapter';
import { THREE_V185_LOADER } from './loaderAdapter';
import { THREE_V185_MATERIAL_HOOKS } from './materialHookAdapter';
import { THREE_V185_RENDERER } from './rendererAdapter';
import { THREE_V185_SHADERS } from './shaderAdapter';

/** Three.js r185 Layer 3 bridge composed from the renderer, material hook, loader and GLSL adapters. */
export const THREE_V185_ADAPTER: ThreeRuntimeAdapter = Object.freeze({
  revision: 185,
  dialect: 'glsl',
  renderer: THREE_V185_RENDERER,
  materialHooks: THREE_V185_MATERIAL_HOOKS,
  loader: THREE_V185_LOADER,
  shaders: THREE_V185_SHADERS,
});

bindThreeAdapter(THREE_V185_ADAPTER);
