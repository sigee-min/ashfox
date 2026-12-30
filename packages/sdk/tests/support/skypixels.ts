import * as THREE from 'three';
import { createAshfoxWorldAtmosphere } from '../../../library/sdk/three/adapters/v185';

export const skyModes = ['direct', 'mobile', 'balanced', 'high', 'ultra'] as const;

export function renderSky(
  scene: THREE.Scene,
  renderer: THREE.WebGLRenderer,
  mode: (typeof skyModes)[number],
  worldMeta: typeof import('./worldatmo').noonWorld,
): void {
  const quality = mode === 'direct' ? 'high' : mode;
  const root = new THREE.Group();
  root.userData.worldMeta = worldMeta;
  scene.add(root);
  const camera = new THREE.PerspectiveCamera(55, 4 / 3, 0.1, 200);
  camera.lookAt(0, 1, -1);
  const atmosphere = createAshfoxWorldAtmosphere(scene, renderer, { quality });
  try {
    atmosphere.attach(root, camera);
    atmosphere.setEnabled(true);
    atmosphere.updateStill(camera);
    // A missing sky must fail even when the atmosphere normally clears to opaque fog.
    renderer.setClearColor(0, 0);
    renderer.render(scene, camera);
  } finally {
    atmosphere.dispose();
  }
}
