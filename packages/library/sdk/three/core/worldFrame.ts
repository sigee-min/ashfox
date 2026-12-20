import * as THREE from 'three';

/** Cache the inputs to Three's world transform. Calling Camera.updateWorldMatrix repeatedly
 * decomposes the view matrix even when neither the camera nor its rig has moved. */
interface WorldTransformCache {
  readonly position: THREE.Vector3;
  readonly quaternion: THREE.Quaternion;
  readonly scale: THREE.Vector3;
  readonly pivot: THREE.Vector3;
  readonly local: THREE.Matrix4;
  readonly parentWorld: THREE.Matrix4;
  readonly world: THREE.Matrix4;
  parent: THREE.Object3D | null;
  hasPivot: boolean;
  autoLocal: boolean;
  autoWorld: boolean;
}

const worldTransformCache = new WeakMap<THREE.Object3D, WorldTransformCache>();

export function refreshWorldTransform(object: THREE.Object3D): void {
  const parent = object.parent;
  if (parent) refreshWorldTransform(parent);
  let cache = worldTransformCache.get(object);
  if (
    cache &&
    !object.matrixWorldNeedsUpdate &&
    cache.parent === parent &&
    (!parent || cache.parentWorld.equals(parent.matrixWorld)) &&
    cache.autoLocal === object.matrixAutoUpdate &&
    cache.autoWorld === object.matrixWorldAutoUpdate &&
    cache.world.equals(object.matrixWorld) &&
    (object.matrixAutoUpdate
      ? cache.position.equals(object.position) &&
        cache.quaternion.equals(object.quaternion) &&
        cache.scale.equals(object.scale) &&
        cache.hasPivot === Boolean(object.pivot) &&
        (!object.pivot || cache.pivot.equals(object.pivot))
      : cache.local.equals(object.matrix))
  )
    return;
  object.updateWorldMatrix(false, false, true);
  if (!cache) {
    cache = {
      position: new THREE.Vector3(),
      quaternion: new THREE.Quaternion(),
      scale: new THREE.Vector3(),
      pivot: new THREE.Vector3(),
      local: new THREE.Matrix4(),
      parentWorld: new THREE.Matrix4(),
      world: new THREE.Matrix4(),
      parent: null,
      hasPivot: false,
      autoLocal: false,
      autoWorld: false,
    };
    worldTransformCache.set(object, cache);
  }
  cache.parent = parent;
  if (parent) cache.parentWorld.copy(parent.matrixWorld);
  cache.autoLocal = object.matrixAutoUpdate;
  cache.autoWorld = object.matrixWorldAutoUpdate;
  cache.hasPivot = Boolean(object.pivot);
  if (object.pivot) cache.pivot.copy(object.pivot);
  cache.position.copy(object.position);
  cache.quaternion.copy(object.quaternion);
  cache.scale.copy(object.scale);
  cache.local.copy(object.matrix);
  cache.world.copy(object.matrixWorld);
}

/** Resolves a camera's world-space position via the shared transform cache into `out`. */
export const resolveCameraWorldPosition = (
  cam: THREE.Camera,
  out: THREE.Vector3,
): THREE.Vector3 => {
  refreshWorldTransform(cam);
  return out.setFromMatrixPosition(cam.matrixWorld);
};

/**
 * A shader-compatible clock backed by a single unboxed Float64Array slot so
 * advancing with constant or varying timesteps never allocates a boxed
 * HeapNumber on the update path.
 */
export class WorldFrameClock {
  readonly #elapsed = new Float64Array(1);
  readonly #period: number;
  declare value: number;

  constructor(period = 0) {
    this.#period = period;
    // Three clones uniforms through enumerable 'value' properties.
    Object.defineProperty(this, 'value', {
      enumerable: true,
      get: this.readTime,
      set: this.setTime,
    });
  }

  advance(delta: number): void {
    const next = this.#elapsed[0]! + delta;
    this.#elapsed[0] = this.#period > 0 ? next % this.#period : next;
  }

  private readTime(): number {
    return this.#elapsed[0]!;
  }

  private setTime(value: number): void {
    this.#elapsed[0] = value;
  }
}
