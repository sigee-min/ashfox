import * as THREE from 'three';
import type { ThreeCsm } from './adapter';
import { refreshWorldTransform } from './worldFrame';

const FAR_MOVE_SQ = 2.5 * 2.5;
const MAX_CASCADES = 4;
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
  private readonly position = new THREE.Vector3();
  private readonly corner = new THREE.Vector3();
  private readonly bounds = new THREE.Box3();
  private readonly orthoWidth = new Float32Array(MAX_CASCADES);
  private readonly orthoHeight = new Float32Array(MAX_CASCADES);
  private readonly depthNear = new Float32Array(MAX_CASCADES);
  private readonly depthFar = new Float32Array(MAX_CASCADES);
  private readonly placed = new Uint8Array(MAX_CASCADES);
  private readonly placedFrame = new Int32Array(MAX_CASCADES);
  private readonly placedPosX = new Float64Array(MAX_CASCADES);
  private readonly placedPosY = new Float64Array(MAX_CASCADES);
  private readonly placedPosZ = new Float64Array(MAX_CASCADES);
  private readonly placedMinX = new Float64Array(MAX_CASCADES);
  private readonly placedMaxX = new Float64Array(MAX_CASCADES);
  private readonly placedMinY = new Float64Array(MAX_CASCADES);
  private readonly placedMaxY = new Float64Array(MAX_CASCADES);
  private readonly placedMinZ = new Float64Array(MAX_CASCADES);
  private readonly placedMaxZ = new Float64Array(MAX_CASCADES);

  invalidate(): void {
    this.valid = false;
    this.complete = false;
    this.placed.fill(0);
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

  private expandFrustumBox(csm: ThreeCsm, index: number): THREE.Box3 {
    const { near, far } = csm.frustums[index]!.vertices;
    const box = this.bounds.makeEmpty();
    for (let i = 0; i < 4; i++) {
      box.expandByPoint(this.corner.copy(near[i]!).applyMatrix4(this.cameraToLight));
      box.expandByPoint(this.corner.copy(far[i]!).applyMatrix4(this.cameraToLight));
    }
    return box;
  }

  private isCovered(index: number, box: THREE.Box3): boolean {
    return (
      this.placed[index] === 1 &&
      box.min.x >= this.placedMinX[index]! &&
      box.max.x <= this.placedMaxX[index]! &&
      box.min.y >= this.placedMinY[index]! &&
      box.max.y <= this.placedMaxY[index]! &&
      box.min.z >= this.placedMinZ[index]! &&
      box.max.z <= this.placedMaxZ[index]!
    );
  }

  private movedPastThreshold(index: number): boolean {
    const dx = this.position.x - this.placedPosX[index]!;
    const dy = this.position.y - this.placedPosY[index]!;
    const dz = this.position.z - this.placedPosZ[index]!;
    return dx * dx + dy * dy + dz * dz > FAR_MOVE_SQ;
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
    const frame = this.frame++;
    const count = Math.min(MAX_CASCADES, csm.lights.length);
    if (this.valid && this.complete && this.lastMatrix.equals(camera.matrixWorld)) {
      this.dirtyMask = 1;
      return;
    }
    this.position.setFromMatrixPosition(camera.matrixWorld);
    this.cameraToLight.multiplyMatrices(this.inverse, camera.matrixWorld);
    let mask = 1;
    let routinePick = -1;
    let routineAge = -1;
    let routineCount = 0;
    let urgentMask = 0;
    for (let i = 1; i < count; i++) {
      const box = this.expandFrustumBox(csm, i);
      if (!this.valid || !this.isCovered(i, box)) {
        urgentMask |= 1 << i;
        continue;
      }
      if (this.movedPastThreshold(i)) {
        routineCount += 1;
        const age = frame - this.placedFrame[i]!;
        if (age > routineAge) {
          routineAge = age;
          routinePick = i;
        }
      }
    }
    this.place(csm, 0, frame);
    for (let i = 1; i < count; i++) {
      const refresh = (urgentMask & (1 << i)) !== 0 || i === routinePick;
      if (refresh) {
        csm.lights[i]!.shadow.needsUpdate = true;
        this.place(csm, i, frame);
        mask |= 1 << i;
      }
    }
    this.dirtyMask = mask;
    this.complete = routineCount <= (routinePick >= 1 ? 1 : 0);
    if (this.complete) this.lastMatrix.copy(camera.matrixWorld);
    this.valid = true;
  }

  private place(csm: ThreeCsm, index: number, frame: number): void {
    const box = this.expandFrustumBox(csm, index);
    const light = csm.lights[index]!;
    const camera = light.shadow.camera;
    const spanW = Math.abs(camera.right - camera.left);
    const spanH = Math.abs(camera.top - camera.bottom);
    const width = spanW / csm.shadowMapSize;
    const height = spanH / csm.shadowMapSize;
    // Stabilize lateral X/Y and depth Z axes to whole shadow texels to eliminate shimmer.
    const center = box.getCenter(this.corner);
    const cx = Math.floor(center.x / width) * width;
    const cy = Math.floor(center.y / height) * height;
    const cz = Math.round((box.max.z + csm.lightMargin) / width) * width;
    center.set(cx, cy, cz).applyMatrix4(this.basis);
    light.position.copy(center);
    light.target.position.copy(center).add(this.direction);
    light.updateMatrixWorld();
    light.target.updateMatrixWorld();
    // Stabilized per-cascade depth and normal bias scaled to texel size in metres.
    const depthSpan = Math.max(camera.far - camera.near, 1);
    light.shadow.bias = -cascadeDepthBias(Math.max(width, height), depthSpan);
    light.shadow.normalBias = Math.max(width, height) * CASCADE_NORMAL_BIAS_TEXELS;
    if (index >= 0 && index < MAX_CASCADES) {
      this.orthoWidth[index] = spanW;
      this.orthoHeight[index] = spanH;
      this.depthNear[index] = camera.near;
      this.depthFar[index] = camera.far;
      this.placed[index] = 1;
      this.placedFrame[index] = frame;
      this.placedPosX[index] = this.position.x;
      this.placedPosY[index] = this.position.y;
      this.placedPosZ[index] = this.position.z;
      this.placedMinX[index] = cx - spanW * 0.5 + width;
      this.placedMaxX[index] = cx + spanW * 0.5 - width;
      this.placedMinY[index] = cy - spanH * 0.5 + height;
      this.placedMaxY[index] = cy + spanH * 0.5 - height;
      this.placedMinZ[index] = cz - camera.far + width;
      this.placedMaxZ[index] = cz - camera.near;
    }
  }
}
