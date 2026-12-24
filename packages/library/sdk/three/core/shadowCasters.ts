import * as THREE from 'three';
import type { PointShadowBounds, PointShadowDirtyKind } from '../../spec/pointShadows';
import type { ThreePointShadowCaster } from './adapter';

interface MutableBounds {
  min: [number, number, number];
  max: [number, number, number];
}

interface PointCasterMaterialSnapshot {
  readonly refs: unknown[];
  readonly values: number[];
}

interface PointCasterSnapshot {
  readonly caster: ThreePointShadowCaster;
  readonly bounds: MutableBounds;
  readonly prevBounds: MutableBounds;
  dynamic: boolean;
  geometry: THREE.BufferGeometry;
  readonly pose: number[];
  positionVersion: number;
  readonly attributes: (THREE.BufferAttribute | THREE.InterleavedBufferAttribute)[];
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

function fillPointCasterAttributes(
  caster: ThreePointShadowCaster,
  out: (THREE.BufferAttribute | THREE.InterleavedBufferAttribute)[],
): void {
  out.length = 0;
  const geometry = caster.geometry;
  const { position, skinIndex, skinWeight } = geometry.attributes;
  if (position) out.push(position);
  if (geometry.index) out.push(geometry.index);
  if (skinIndex) out.push(skinIndex);
  if (skinWeight) out.push(skinWeight);
  const morphPos = geometry.morphAttributes.position;
  if (morphPos) {
    for (let i = 0; i < morphPos.length; i++) {
      const attr = morphPos[i];
      if (attr) out.push(attr);
    }
  }
}

function pointAttributeVersion(
  attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
): number {
  return attribute instanceof THREE.InterleavedBufferAttribute
    ? attribute.data.version
    : attribute.version;
}

function fillPointCasterPose(
  caster: ThreePointShadowCaster,
  attributes: readonly (THREE.BufferAttribute | THREE.InterleavedBufferAttribute)[],
  out: number[],
): void {
  out.length = 0;
  const els = caster.matrixWorld.elements;
  for (let i = 0; i < els.length; i++) out.push(els[i]!);
  out.push(casterMotion.get(caster) ?? 0);
  for (let i = 0; i < attributes.length; i++) {
    out.push(pointAttributeVersion(attributes[i]!));
  }
  out.push(caster.geometry.drawRange.start, caster.geometry.drawRange.count);
  if (caster instanceof THREE.InstancedMesh) out.push(caster.instanceMatrix.version, caster.count);
  if (caster instanceof THREE.Mesh && caster.morphTargetInfluences) {
    const influences = caster.morphTargetInfluences;
    for (let i = 0; i < influences.length; i++) out.push(influences[i]!);
  }
  if (caster instanceof THREE.SkinnedMesh) {
    const bones = caster.skeleton.bones;
    for (let i = 0; i < bones.length; i++) {
      const bEls = bones[i]!.matrixWorld.elements;
      for (let j = 0; j < bEls.length; j++) out.push(bEls[j]!);
    }
  }
}

function copyBounds(src: PointShadowBounds, dst: MutableBounds): void {
  dst.min[0] = src.min[0];
  dst.min[1] = src.min[1];
  dst.min[2] = src.min[2];
  dst.max[0] = src.max[0];
  dst.max[1] = src.max[1];
  dst.max[2] = src.max[2];
}

function writePointCasterBounds(
  caster: ThreePointShadowCaster,
  scratch: THREE.Box3,
  out: MutableBounds,
): void {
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
  out.min[0] = scratch.min.x;
  out.min[1] = scratch.min.y;
  out.min[2] = scratch.min.z;
  out.max[0] = scratch.max.x;
  out.max[1] = scratch.max.y;
  out.max[2] = scratch.max.z;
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
  for (let i = 0; i < planes.length; i++) {
    const plane = planes[i]!;
    values.push(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
  }
}

function fillPointCasterMaterialState(
  caster: ThreePointShadowCaster,
  refs: unknown[],
  values: number[],
): void {
  refs.length = 0;
  values.length = 0;
  const isArray = Array.isArray(caster.material);
  const matCount = Array.isArray(caster.material) ? caster.material.length : 1;
  const groups = caster.geometry.groups;
  refs.push(caster.customDistanceMaterial ?? null, caster.customDepthMaterial ?? null);
  values.push(isArray ? 1 : 0, matCount, groups.length);
  if (caster.customDistanceMaterial) {
    pushPointMaterialState(caster.customDistanceMaterial as PointCasterSurface, refs, values);
  }
  if (caster.customDepthMaterial) {
    pushPointMaterialState(caster.customDepthMaterial as PointCasterSurface, refs, values);
  }
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!;
    values.push(group.start, group.count, group.materialIndex ?? 0);
  }
  if (isArray) {
    const mats = caster.material as readonly THREE.Material[];
    for (let i = 0; i < mats.length; i++) {
      pushPointMaterialState(mats[i] as PointCasterSurface, refs, values);
    }
  } else {
    pushPointMaterialState(caster.material as PointCasterSurface, refs, values);
  }
}

function sameArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameNumberArray(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    if (av !== bv && !(Number.isNaN(av) && Number.isNaN(bv))) return false;
  }
  return true;
}

function copyInto<T>(src: readonly T[], dst: T[]): void {
  dst.length = src.length;
  for (let i = 0; i < src.length; i++) dst[i] = src[i]!;
}

export function isPointCaster(object: THREE.Object3D): object is ThreePointShadowCaster {
  if (!object.castShadow) return false;
  if (!(
    object instanceof THREE.Mesh ||
    object instanceof THREE.Line ||
    object instanceof THREE.Points
  )) {
    return false;
  }
  if (Array.isArray(object.material)) {
    for (let i = 0; i < object.material.length; i++) {
      if (object.material[i]!.visible) return true;
    }
    return false;
  }
  return object.material.visible;
}

function refillSnapshotResult(
  source: Map<ThreePointShadowCaster, PointCasterSnapshot>,
  out: PointCasterSnapshot[],
): readonly PointCasterSnapshot[] {
  out.length = 0;
  for (const entry of source.values()) out.push(entry);
  return out;
}

/** Snapshot the live caster set once per frame using double-buffered maps and pooled scratch
 * arrays so steady-state frames perform zero heap allocations. */
export function createPointCasterIndex() {
  let previous = new Map<ThreePointShadowCaster, PointCasterSnapshot>();
  let current = new Map<ThreePointShadowCaster, PointCasterSnapshot>();
  const result: PointCasterSnapshot[] = [];
  const scratch = new THREE.Box3();
  const tempAttrs: (THREE.BufferAttribute | THREE.InterleavedBufferAttribute)[] = [];
  const tempPose: number[] = [];
  const tempRefs: unknown[] = [];
  const tempValues: number[] = [];
  return {
    collect(
      scene: THREE.Scene,
      view: THREE.Camera,
      change: (
        previous: PointShadowBounds | undefined,
        next: PointShadowBounds | undefined,
        kind: PointShadowDirtyKind,
      ) => void,
    ): readonly PointCasterSnapshot[] {
      current.clear();
      scene.traverseVisible((object) => {
        if (object instanceof THREE.LOD && object.autoUpdate && object.layers.test(view.layers))
          object.update(view);
        if (!isPointCaster(object) || !object.layers.test(view.layers)) return;
        const old = previous.get(object);
        const knownDynamic = isDynamicPointCaster(object);
        fillPointCasterAttributes(object, tempAttrs);
        fillPointCasterPose(object, tempAttrs, tempPose);
        fillPointCasterMaterialState(object, tempRefs, tempValues);
        const positionVersion = tempAttrs[0] ? pointAttributeVersion(tempAttrs[0]) : -1;
        const geometrySame = Boolean(
          old &&
          old.geometry === object.geometry &&
          sameArray(old.attributes, tempAttrs) &&
          sameArray(old.pose, tempPose),
        );
        const materialSame = Boolean(
          old &&
          sameArray(old.materialState.refs, tempRefs) &&
          sameNumberArray(old.materialState.values, tempValues),
        );
        if (old && old.dynamic === knownDynamic && geometrySame && materialSame) {
          current.set(object, old);
          return;
        }
        // A changed position buffer invalidates Three's lazily cached geometry bounds too.
        if (
          old &&
          (old.geometry !== object.geometry ||
            old.attributes[0] !== tempAttrs[0] ||
            old.positionVersion !== positionVersion)
        ) {
          object.geometry.computeBoundingBox();
        }
        // Explicit marking and geometry or pose changes both remove the old static footprint.
        // Material-only edits on a static caster stay on the static layer.
        const becameDynamic = old !== undefined && !old.dynamic && (knownDynamic || !geometrySame);
        const dynamic = becameDynamic || knownDynamic;
        let entry: PointCasterSnapshot;
        let oldBounds: PointShadowBounds | undefined;
        if (old) {
          copyBounds(old.bounds, old.prevBounds);
          oldBounds = old.prevBounds;
          entry = old;
        } else {
          entry = {
            caster: object,
            bounds: { min: [0, 0, 0], max: [0, 0, 0] },
            prevBounds: { min: [0, 0, 0], max: [0, 0, 0] },
            dynamic,
            geometry: object.geometry,
            pose: [],
            positionVersion,
            attributes: [],
            materialState: { refs: [], values: [] },
          };
        }
        if (!geometrySame || !old) writePointCasterBounds(object, scratch, entry.bounds);
        entry.dynamic = dynamic;
        entry.geometry = object.geometry;
        entry.positionVersion = positionVersion;
        copyInto(tempPose, entry.pose);
        copyInto(tempAttrs, entry.attributes);
        copyInto(tempRefs, entry.materialState.refs);
        copyInto(tempValues, entry.materialState.values);
        current.set(object, entry);
        if (becameDynamic) {
          dynamicCasters.add(object);
          change(oldBounds, undefined, 'static');
          change(undefined, entry.bounds, 'dynamic');
        } else {
          change(oldBounds, entry.bounds, dynamic ? 'dynamic' : 'static');
        }
      });
      for (const [caster, old] of previous) {
        if (!current.has(caster)) {
          change(old.bounds, undefined, old.dynamic ? 'dynamic' : 'static');
        }
      }
      const next = current;
      current = previous;
      previous = next;
      current.clear();
      // Return a reusable snapshot array so multi-face/multi-light loops never exhaust a MapIterator.
      return refillSnapshotResult(previous, result);
    },
    clear() {
      previous.clear();
      current.clear();
      result.length = 0;
    },
  };
}
