import type * as THREE from 'three';
import {
  ASHFOX_POM_ENABLE_UNIFORM,
  WORLD_WATER_TUNING,
} from '@ashfox/engine-core/exports/worldSdk';
import { bindWorldRootPom as bindSdkWorldRootPom } from '../../../library/sdk/three/v185/worldWaterPom';
import { isSoftwareWebGl } from './webglSoftware';

export { ASHFOX_POM_ENABLE_UNIFORM };

/** Traverses `root` and binds terrain `Texture2DArray` + POM shaders (skipping horizon & LOD1/2-only mats). */
export const bindWorldRootPom = (
  root: THREE.Object3D,
  worldRoot: THREE.Object3D | null = root,
): void =>
  bindSdkWorldRootPom(root, worldRoot, {
    waterTuning: WORLD_WATER_TUNING,
    isSoftwareRenderer: isSoftwareWebGl,
  });
