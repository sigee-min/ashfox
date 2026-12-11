import * as THREE from 'three';
import type { PointShadowBounds } from '../../spec/pointShadows';
import type { ThreePointShadowCaster } from './adapter';

interface PointCasterSnapshot {
  readonly caster: ThreePointShadowCaster;
  readonly bounds: PointShadowBounds;
  readonly geometry: THREE.BufferGeometry;
  readonly pose: readonly number[];
  readonly positionVersion: number;
  readonly attributes: readonly (THREE.BufferAttribute | THREE.InterleavedBufferAttribute)[];
}

const casterMotion = new WeakMap<ThreePointShadowCaster, number>();

/** Shader-animated casters explicitly declare motion not represented by their object matrices. */
export function markPointCasterMotion(caster: ThreePointShadowCaster): void {
  casterMotion.set(caster, (casterMotion.get(caster) ?? 0) + 1);
}

function pointCasterAttributes(
  caster: ThreePointShadowCaster,
): (THREE.BufferAttribute | THREE.InterleavedBufferAttribute)[] {
  const geometry = caster.geometry;
  return [
    geometry.attributes.position,
    geometry.index,
    geometry.attributes.skinIndex,
    geometry.attributes.skinWeight,
    ...(geometry.morphAttributes.position ?? []),
  ].filter((a): a is THREE.BufferAttribute | THREE.InterleavedBufferAttribute => Boolean(a));
}

function pointAttributeVersion(
  attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
): number {
  return attribute instanceof THREE.InterleavedBufferAttribute
    ? attribute.data.version
    : attribute.version;
}

function pointCasterPose(
  caster: ThreePointShadowCaster,
  attributes: readonly (THREE.BufferAttribute | THREE.InterleavedBufferAttribute)[],
): number[] {
  const pose = [...caster.matrixWorld.elements, casterMotion.get(caster) ?? 0];
  for (const attribute of attributes) {
    pose.push(pointAttributeVersion(attribute));
  }
  pose.push(caster.geometry.drawRange.start, caster.geometry.drawRange.count);
  if (caster instanceof THREE.InstancedMesh) pose.push(caster.instanceMatrix.version, caster.count);
  if (caster instanceof THREE.Mesh && caster.morphTargetInfluences)
    pose.push(...caster.morphTargetInfluences);
  if (caster instanceof THREE.SkinnedMesh) {
    for (const bone of caster.skeleton.bones) pose.push(...bone.matrixWorld.elements);
  }
  return pose;
}

function pointCasterBounds(caster: ThreePointShadowCaster, scratch: THREE.Box3): PointShadowBounds {
  const geometry = caster.geometry;
  if (caster instanceof THREE.InstancedMesh || caster instanceof THREE.SkinnedMesh) {
    caster.computeBoundingBox();
    scratch.copy(caster.boundingBox!);
  } else {
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    scratch.copy(geometry.boundingBox!);
  }
  scratch.applyMatrix4(caster.matrixWorld);
  return { min: scratch.min.toArray(), max: scratch.max.toArray() };
}

function isPointCaster(object: THREE.Object3D): object is ThreePointShadowCaster {
  return (
    object.castShadow &&
    (object instanceof THREE.Mesh ||
      object instanceof THREE.Line ||
      object instanceof THREE.Points) &&
    (Array.isArray(object.material)
      ? object.material.some((m) => m.visible)
      : object.material.visible)
  );
}

/** Snapshot the live caster set once per frame, not once per cube face. Bounds are recomputed
 * only for changed casters; set differences represent stream/LOD changes and visibility. */
export function createPointCasterIndex() {
  let previous = new Map<ThreePointShadowCaster, PointCasterSnapshot>();
  const scratch = new THREE.Box3();
  return {
    collect(
      scene: THREE.Scene,
      view: THREE.Camera,
      change: (
        previous: PointShadowBounds | undefined,
        next: PointShadowBounds | undefined,
      ) => void,
    ): Iterable<PointCasterSnapshot> {
      const next = new Map<ThreePointShadowCaster, PointCasterSnapshot>();
      scene.traverseVisible((object) => {
        if (object instanceof THREE.LOD && object.autoUpdate && object.layers.test(view.layers))
          object.update(view);
        if (!isPointCaster(object) || !object.layers.test(view.layers)) return;
        const old = previous.get(object);
        const attributes = pointCasterAttributes(object);
        const pose = pointCasterPose(object, attributes);
        const positionVersion = attributes[0] ? pointAttributeVersion(attributes[0]) : -1;
        if (
          old &&
          old.geometry === object.geometry &&
          old.attributes.length === attributes.length &&
          attributes.every((attribute, i) => attribute === old.attributes[i]) &&
          old.pose.length === pose.length &&
          pose.every((value, i) => value === old.pose[i])
        ) {
          next.set(object, old);
          return;
        }
        // A changed position buffer invalidates Three's lazily cached geometry bounds too.
        if (
          old &&
          (old.geometry !== object.geometry ||
            old.attributes[0] !== attributes[0] ||
            old.positionVersion !== positionVersion)
        ) {
          object.geometry.computeBoundingBox();
        }
        const bounds = pointCasterBounds(object, scratch);
        next.set(object, {
          caster: object,
          bounds,
          geometry: object.geometry,
          pose,
          attributes,
          positionVersion,
        });
        change(old?.bounds, bounds);
      });
      for (const [caster, old] of previous) if (!next.has(caster)) change(old.bounds, undefined);
      previous = next;
      return next.values();
    },
    clear() {
      previous.clear();
    },
  };
}
