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

/**
 * A shader-compatible clock that accumulates a run of equal timesteps as an
 * integer frame count. No boxed floating-point accumulator is written on
 * steady simulation ticks; the scalar is evaluated when a consumer reads it.
 */
export class WorldFrameClock {
  #elapsed = 0;
  #delta: number | null = null;
  #frames = 0;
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
    if (this.#delta === delta && this.#frames < 0x3fff_ffff) {
      this.#frames += 1;
      return;
    }
    this.#elapsed = this.readTime();
    this.#delta = delta;
    this.#frames = 1;
  }

  private readTime(): number {
    const elapsed = this.#elapsed + (this.#delta ?? 0) * this.#frames;
    return this.#period > 0 ? elapsed % this.#period : elapsed;
  }

  private setTime(value: number): void {
    this.#elapsed = value;
    this.#delta = null;
    this.#frames = 0;
  }
}
