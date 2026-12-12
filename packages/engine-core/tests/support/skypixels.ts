import * as THREE from 'three';
import {
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
} from '../../../../packages/library/sdk/three/adapters/v185';

export const skyModes = ['direct', 'mobile', 'balanced', 'high', 'ultra'] as const;

export function renderSky(
  scene: THREE.Scene,
  renderer: THREE.WebGLRenderer,
  mode: (typeof skyModes)[number],
): void {
  const quality = mode === 'direct' ? 'high' : mode;
  const root = new THREE.Group();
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
    if (mode === 'direct') return renderer.render(scene, camera);
    const post = createAshfoxWorldPost(renderer, scene, { quality });
    try {
      post.setEnabled(true);
      if (!post.render(camera)) throw new Error('Post pass skipped');
    } finally {
      post.dispose();
    }
  } finally {
    atmosphere.dispose();
  }
}
