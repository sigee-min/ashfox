import * as THREE from 'three';
import type { ViewerContext } from '../../../../../packages/render-core/src/devViewer/contract';

export const stubStudio: ViewerContext['createStudioEnvironment'] = (_renderer, scene) => {
  const key = new THREE.DirectionalLight();
  scene.add(key);
  return {
    prepare() {},
    setCamera() {},
    render() {},
    rebake() {},
    setBackdrop() {},
    dispose() {
      key.dispose();
    },
  };
};
