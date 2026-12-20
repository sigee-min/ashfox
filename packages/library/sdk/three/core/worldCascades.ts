import * as THREE from 'three';
import type { ThreeCsm } from './adapter';
import { refreshWorldTransform } from './worldFrame';

const FAR_MOVE_SQ = 0.75 * 0.75;
const CASCADE_BIAS_SCALE = 0.85;
const CASCADE_NORMAL_BIAS_TEXELS = 1.1;

function cascadeDepthBias(texelWidthM: number, depthSpanM: number): number {
  const span = Math.max(depthSpanM, 0.001);
  return Math.max(0.00005, (Math.max(texelWidthM, 0) * CASCADE_BIAS_SCALE) / span);
}

export class WorldCascades {
  private frame = 0;
  private valid = false;
  private complete = false;
  private dirtyMask = 0;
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
  private readonly orthoWidth = new Float32Array(4);
  private readonly orthoHeight = new Float32Array(4);
  private readonly depthNear = new Float32Array(4);
  private readonly depthFar = new Float32Array(4);

  invalidate(): void {
    this.valid = false;
  }

  reset(): void {
    this.frame = 0;
    this.dirtyMask = 0;
    this.invalidate();
    this.lastProjection.identity();
  }

  still(camera: THREE.Camera): void {
    this.lastProjection.copy(camera.projectionMatrix);
    this.invalidate();
  }

  getDirtyMask(): number {
    return this.dirtyMask;
  }

  getCascadeOrtho(index: number, out: THREE.Vector4): THREE.Vector4 {
    const i = index < 0 ? 0 : index > 3 ? 3 : index;
    return out.set(
      this.orthoWidth[i]!,
      this.orthoHeight[i]!,
      this.depthNear[i]!,
      this.depthFar[i]!,
    );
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
    let mask = 1;
    for (let i = 1; i < csm.lights.length; i++) {
      csm.lights[i]!.shadow.needsUpdate = refresh;
      if (refresh) mask |= 1 << i;
    }
    this.dirtyMask = cached ? 1 : mask;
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
    const spanW = Math.abs(camera.right - camera.left);
    const spanH = Math.abs(camera.top - camera.bottom);
    const width = spanW / csm.shadowMapSize;
    const height = spanH / csm.shadowMapSize;
    const box = this.bounds.makeEmpty();
    for (let i = 0; i < 4; i++) {
      box.expandByPoint(this.corner.copy(near[i]!).applyMatrix4(this.cameraToLight));
      box.expandByPoint(this.corner.copy(far[i]!).applyMatrix4(this.cameraToLight));
    }
    // Stabilize lateral X/Y and depth Z axes to whole shadow texels to eliminate shimmer.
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
    // Stabilized per-cascade depth and normal bias scaled to texel size in metres.
    const depthSpan = Math.max(camera.far - camera.near, 1);
    light.shadow.bias = -cascadeDepthBias(Math.max(width, height), depthSpan);
    light.shadow.normalBias = Math.max(width, height) * CASCADE_NORMAL_BIAS_TEXELS;
    if (index >= 0 && index < 4) {
      this.orthoWidth[index] = spanW;
      this.orthoHeight[index] = spanH;
      this.depthNear[index] = camera.near;
      this.depthFar[index] = camera.far;
    }
  }
}
