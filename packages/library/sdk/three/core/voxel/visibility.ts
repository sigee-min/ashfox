import * as THREE from 'three';
import type { VoxelRuntime } from './runtime';

/** Exists only during one regional render. Shadow and reflection cameras never use it. */
export class VoxelPrimaryView {
  private readonly local = new THREE.Matrix4();
  private readonly box = new THREE.Box3();
  constructor(
    private readonly camera: THREE.Camera,
    private readonly meters: number,
    private readonly abi: VoxelRuntime['abi'],
    private readonly inverse: THREE.Matrix4,
  ) {}
  rejects(camera: THREE.Camera, object: THREE.Object3D, geometry: THREE.BufferGeometry) {
    if (camera !== this.camera || !geometry.boundingBox) return false;
    const { min, max } = this.box
      .copy(geometry.boundingBox)
      .applyMatrix4(this.local.multiplyMatrices(this.inverse, object.matrixWorld));
    min.divideScalar(this.meters);
    max.divideScalar(this.meters);
    return !this.abi.in_view(min.x, min.y, min.z, max.x, max.y, max.z);
  }
}
