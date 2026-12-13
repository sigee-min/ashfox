import * as THREE from 'three';
import type { PointShadowBounds, PointShadowDirtyKind } from '../../spec/pointShadows';
import type { ThreePointShadowCaster } from './adapter';

interface PointCasterMaterialSnapshot {
  readonly refs: readonly unknown[];
  readonly values: readonly number[];
}

interface PointCasterSnapshot {
  readonly caster: ThreePointShadowCaster;
  readonly bounds: PointShadowBounds;
  readonly dynamic: boolean;
  readonly geometry: THREE.BufferGeometry;
  readonly pose: readonly number[];
  readonly positionVersion: number;
  readonly attributes: readonly (THREE.BufferAttribute | THREE.InterleavedBufferAttribute)[];
  readonly materialState: PointCasterMaterialSnapshot;
}

type PointCasterSurface = THREE.Material &
  Partial<THREE.MeshDistanceMaterialProperties> & { wireframe?: boolean };

const casterMotion = new WeakMap<ThreePointShadowCaster, number>();
const managedCasterBoxes = new WeakMap<THREE.InstancedMesh, THREE.Box3>();

export function bindPointCasterBox(mesh: THREE.InstancedMesh, box: THREE.Box3): void {
  managedCasterBoxes.set(mesh, box);
}

const dynamicCasters = new WeakSet<ThreePointShadowCaster>();

/** Marks a caster as dynamic so it overlays the cached static cube instead of baking into it. */
export function markPointCasterDynamic(caster: ThreePointShadowCaster): void {
  dynamicCasters.add(caster);
}

/** Shader-animated casters explicitly declare motion not represented by their object matrices. */
export function markPointCasterMotion(caster: ThreePointShadowCaster): void {
  dynamicCasters.add(caster);
  casterMotion.set(caster, (casterMotion.get(caster) ?? 0) + 1);
}

function isDynamicPointCaster(caster: ThreePointShadowCaster): boolean {
  return (
    dynamicCasters.has(caster) ||
    caster instanceof THREE.SkinnedMesh ||
    (caster instanceof THREE.InstancedMesh &&
      caster.instanceMatrix.usage === THREE.DynamicDrawUsage)
  );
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
  const managed = caster instanceof THREE.InstancedMesh && managedCasterBoxes.get(caster);
  if (managed) {
    scratch.copy(managed);
  } else if (caster instanceof THREE.InstancedMesh || caster instanceof THREE.SkinnedMesh) {
    caster.computeBoundingBox();
    scratch.copy(caster.boundingBox!);
  } else {
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    scratch.copy(geometry.boundingBox!);
  }
  scratch.applyMatrix4(caster.matrixWorld);
  return { min: scratch.min.toArray(), max: scratch.max.toArray() };
}

function pushPointMaterialState(
  material: PointCasterSurface,
  refs: unknown[],
  values: number[],
): void {
  refs.push(
    material,
    material.alphaMap ?? null,
    material.map ?? null,
    material.displacementMap ?? null,
  );
  values.push(
    material.visible ? 1 : 0,
    material.version,
    material.side,
    material.shadowSide ?? -1,
    material.wireframe ? 1 : 0,
    material.alphaTest,
    material.alphaToCoverage ? 1 : 0,
    material.clipShadows ? 1 : 0,
    material.clipIntersection ? 1 : 0,
    material.alphaMap?.version ?? -1,
    material.map?.version ?? -1,
    material.displacementMap?.version ?? -1,
    material.displacementScale ?? 1,
    material.displacementBias ?? 0,
  );
  const planes = material.clipShadows ? material.clippingPlanes : null;
  if (!planes?.length) {
    values.push(0);
    return;
  }
  values.push(planes.length);
  for (const plane of planes) {
    values.push(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
  }
}

function pointCasterMaterialState(caster: ThreePointShadowCaster): PointCasterMaterialSnapshot {
  const materials = Array.isArray(caster.material) ? caster.material : [caster.material];
  const groups = caster.geometry.groups;
  const refs: unknown[] = [caster.customDistanceMaterial ?? null];
  const values: number[] = [
    Array.isArray(caster.material) ? 1 : 0,
    materials.length,
    groups.length,
  ];
  for (const group of groups) {
    values.push(group.start, group.count, group.materialIndex ?? 0);
  }
  for (const material of materials) {
    pushPointMaterialState(material as PointCasterSurface, refs, values);
  }
  return { refs, values };
}

function samePointMaterialState(
  a: PointCasterMaterialSnapshot,
  b: PointCasterMaterialSnapshot,
): boolean {
  if (a.refs.length !== b.refs.length || a.values.length !== b.values.length) {
    return false;
  }
  for (let i = 0; i < a.refs.length; i++) {
    if (a.refs[i] !== b.refs[i]) return false;
  }
  for (let i = 0; i < a.values.length; i++) {
    const av = a.values[i]!;
    const bv = b.values[i]!;
    if (av !== bv && !(Number.isNaN(av) && Number.isNaN(bv))) return false;
  }
  return true;
}

function samePointCasterGeometry(
  old: PointCasterSnapshot,
  caster: ThreePointShadowCaster,
  attributes: readonly (THREE.BufferAttribute | THREE.InterleavedBufferAttribute)[],
  pose: readonly number[],
): boolean {
  return (
    old.geometry === caster.geometry &&
    old.attributes.length === attributes.length &&
    attributes.every((attribute, i) => attribute === old.attributes[i]) &&
    old.pose.length === pose.length &&
    pose.every((value, i) => value === old.pose[i])
  );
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
        kind: PointShadowDirtyKind,
      ) => void,
    ): Iterable<PointCasterSnapshot> {
      const next = new Map<ThreePointShadowCaster, PointCasterSnapshot>();
      scene.traverseVisible((object) => {
        if (object instanceof THREE.LOD && object.autoUpdate && object.layers.test(view.layers))
          object.update(view);
        if (!isPointCaster(object) || !object.layers.test(view.layers)) return;
        const old = previous.get(object);
        const knownDynamic = isDynamicPointCaster(object);
        const attributes = pointCasterAttributes(object);
        const pose = pointCasterPose(object, attributes);
        const materialState = pointCasterMaterialState(object);
        const positionVersion = attributes[0] ? pointAttributeVersion(attributes[0]) : -1;
        const geometrySame = Boolean(old && samePointCasterGeometry(old, object, attributes, pose));
        const materialSame = Boolean(
          old && samePointMaterialState(old.materialState, materialState),
        );
        if (old && old.dynamic === knownDynamic && geometrySame && materialSame) {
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
        const bounds = geometrySame && old ? old.bounds : pointCasterBounds(object, scratch);
        // Explicit marking and geometry or pose changes both remove the old static footprint.
        // Material-only edits on a static caster stay on the static layer.
        const becameDynamic = old !== undefined && !old.dynamic && (knownDynamic || !geometrySame);
        const dynamic = becameDynamic || knownDynamic;
        next.set(object, {
          caster: object,
          bounds,
          dynamic,
          geometry: object.geometry,
          pose,
          attributes,
          positionVersion,
          materialState,
        });
        if (becameDynamic) {
          dynamicCasters.add(object);
          change(old.bounds, undefined, 'static');
          change(undefined, bounds, 'dynamic');
        } else {
          change(old?.bounds, bounds, dynamic ? 'dynamic' : 'static');
        }
      });
      for (const [caster, old] of previous) {
        if (!next.has(caster)) change(old.bounds, undefined, old.dynamic ? 'dynamic' : 'static');
      }
      previous = next;
      return next.values();
    },
    clear() {
      previous.clear();
    },
  };
}
