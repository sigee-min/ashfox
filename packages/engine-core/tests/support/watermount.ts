import type * as THREE from 'three';
import {
  bindWaterMeshes,
  createWaterSurfaceRegistry,
} from '../../../library/sdk/three/core/worldWaterMount';

/** The water of a root as a regional world drives it: its meshes bound, then the sky, then the eye. */
export const mountWater = (root: THREE.Object3D) => {
  const water = createWaterSurfaceRegistry({});
  let advance = false;
  let seen: THREE.Scene | null = null;
  const bind = (): void => {
    const found = new Set<THREE.Mesh>();
    bindWaterMeshes(root, found, null, water.adoptExportedConfig);
    if (found.size === water.meshes.size && [...found].every((m) => water.meshes.has(m))) return;
    water.meshes.clear();
    for (const mesh of found) water.meshes.add(mesh);
    water.syncBinding();
    if (found.size === 0 && seen) water.updateUnderwater(seen);
  };
  bind();
  return {
    update(dt: number, env?: Parameters<typeof water.syncEnv>[0]): void {
      bind();
      water.advanceTime(dt);
      advance = dt > 0;
      water.syncEnv(env);
    },
    prepareCamera(scene: THREE.Scene, camera: THREE.Camera): void {
      seen = scene;
      bind();
      if (water.meshes.size > 0) water.updateUnderwater(scene, camera, true, false, advance);
      advance = false;
    },
    dispose(): void {
      water.dispose(seen);
    },
  };
};
