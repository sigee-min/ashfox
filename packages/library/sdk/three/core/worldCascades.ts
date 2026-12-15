import * as THREE from 'three';
import type { ThreeCsm } from './adapter';
import { refreshWorldTransform } from './worldFrame';

const FAR_MOVE_SQ = 0.75 * 0.75;

export class WorldCascades {
  private frame = 0;
  private valid = false;
  private complete = false;
  private readonly origin = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly direction = new THREE.Vector3();
  private readonly basis = new THREE.Matrix4();
  private readonly inverse = new THREE.Matrix4();
  private readonly cameraToLight = new THREE.Matrix4();
  private readonly lastMatrix = new THREE.Matrix4();
  private readonly lastProjection = new THREE.Matrix4();
  private readonly lastCamera = new THREE.Vector3();
  private readonly position = new THREE.Vector3();
  private readonly corner = new THREE.Vector3();
  private readonly bounds = new THREE.Box3();

  invalidate(): void {
    this.valid = false;
  }

  reset(): void {
    this.frame = 0;
    this.invalidate();
    this.lastProjection.identity();
  }

  still(camera: THREE.Camera): void {
    this.lastProjection.copy(camera.projectionMatrix);
    this.invalidate();
  }

  update(csm: ThreeCsm, camera: THREE.Camera): void {
    refreshWorldTransform(camera);
    // Repartition only when the camera projection changes. The tier owns the split callback.
    if (csm.camera !== camera || !this.lastProjection.equals(camera.projectionMatrix)) {
      csm.camera = camera;
      csm.updateFrustums();
      this.still(camera);
    }
    if (!this.direction.equals(csm.lightDirection)) {
      this.direction.copy(csm.lightDirection);
      this.basis.lookAt(this.origin, this.direction, this.up);
      this.inverse.copy(this.basis).invert();
      this.invalidate();
    }
    const odd = (this.frame++ & 1) === 1;
    const cached = this.valid && this.complete && this.lastMatrix.equals(camera.matrixWorld);
    this.position.setFromMatrixPosition(camera.matrixWorld);
    const refresh =
      odd || !this.valid || this.position.distanceToSquared(this.lastCamera) > FAR_MOVE_SQ;
    for (let i = 1; i < csm.lights.length; i++) csm.lights[i]!.shadow.needsUpdate = refresh;
    if (cached) return;
    this.cameraToLight.multiplyMatrices(this.inverse, camera.matrixWorld);
    const count = refresh ? csm.lights.length : 1;
    this.complete = count === csm.lights.length;
    if (this.complete) {
      this.lastCamera.copy(this.position);
      this.lastMatrix.copy(camera.matrixWorld);
    }
    for (let i = 0; i < count; i++) this.place(csm, i);
    this.valid = true;
  }

  private place(csm: ThreeCsm, index: number): void {
    const { near, far } = csm.frustums[index]!.vertices;
    const light = csm.lights[index]!;
    const camera = light.shadow.camera;
    const width = (camera.right - camera.left) / csm.shadowMapSize;
    const height = (camera.top - camera.bottom) / csm.shadowMapSize;
    const box = this.bounds.makeEmpty();
    for (let i = 0; i < 4; i++) {
      box.expandByPoint(this.corner.copy(near[i]!).applyMatrix4(this.cameraToLight));
      box.expandByPoint(this.corner.copy(far[i]!).applyMatrix4(this.cameraToLight));
    }
    // r185 floors the lateral axes. Ashfox also stabilizes depth to a whole texel.
    const center = box.getCenter(this.position);
    center
      .set(
        Math.floor(center.x / width) * width,
        Math.floor(center.y / height) * height,
        Math.round((box.max.z + csm.lightMargin) / width) * width,
      )
      .applyMatrix4(this.basis);
    light.position.copy(center);
    light.target.position.copy(center).add(this.direction);
    light.updateMatrixWorld();
    light.target.updateMatrixWorld();
  }
}
