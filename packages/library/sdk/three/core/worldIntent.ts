import * as THREE from 'three';
import { readResolvedCamera, type ResolvedCamera } from '../../spec/camera';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';

export function applyWorldLens(camera: THREE.Camera | undefined, intent: ResolvedCamera): void {
  if (camera instanceof THREE.PerspectiveCamera && camera.fov !== intent.fov) {
    camera.fov = intent.fov;
    camera.updateProjectionMatrix();
  }
}

/** The atmosphere reads this root's active lens and focus point each frame. */
export function setWorldCamera(
  root: THREE.Object3D,
  intent: ResolvedCamera,
  camera?: THREE.Camera,
  target?: readonly [number, number, number],
): void {
  readResolvedCamera(intent);
  const meta = root.userData.worldMeta;
  meta.cameraSpawn = {
    ...meta.cameraSpawn,
    camera: intent,
    fovDeg: intent.fov,
    ...(target && { target }),
  };
  applyWorldLens(camera, intent);
}

export function readWorldQuality(tier: LookQualityTier): LookQualityTier {
  if (typeof tier !== 'string') throw new Error('Invalid quality tier');
  if (!Object.hasOwn(LOOK_QUALITY_TIERS, tier)) throw new Error('Invalid quality "' + tier + '"');
  return tier;
}

export function setWorldQuality<T>(tier: LookQualityTier, apply: (tier: LookQualityTier) => T): T {
  return apply(readWorldQuality(tier));
}
