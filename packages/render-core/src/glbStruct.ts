import * as THREE from 'three';

import type { StructureProduct } from '@ashfox/engine-core';
import { reviveTransportBytes } from '@ashfox/internal-contracts';
import {
  bindChunkFloraMeshes,
  computeRenderedSceneBounds,
  prepareAshfoxTemplate,
  releaseFloraDepthMaterials,
} from '../../../packages/library/sdk/three/adapters/v185';
import { createObservationDiorama } from './diorama';
import { disposeGlbTree, parseGlbBytes } from './glbLoad';
import { glbLook } from './viewportEnvironment';
import { isThreeMesh } from './threeGuards';

export interface StructureObservationSlice {
  readonly label: string;
  readonly cutY: number;
  readonly glb?: Uint8Array;
  readonly bakedCutawayY?: number;
}

export interface StructureObservationPayload {
  readonly surfaces: StructureProduct['surfaces'];
  readonly id: string;
  readonly isTree: boolean;
  readonly size: readonly [number, number, number];
  readonly glb: Uint8Array;
  readonly bakedCutawayY?: number;
  readonly playableMeta: StructureProduct['playableMeta'];
  readonly floors: readonly StructureProduct['grid']['floors'][number][];
  readonly rooms: readonly StructureProduct['grid']['rooms'][number][];
  readonly cutSlices?: readonly StructureObservationSlice[];
}

export interface StructureSceneBuildOptions {
  readonly glb?: Uint8Array;
  readonly bakedCutawayY?: number;
  readonly twilight?: boolean;
  readonly clipY?: number;
  readonly dioramaBase?: boolean;
}

export interface StructureSceneHandle {
  readonly look: import('../../../packages/library/sdk/spec/look').ResolvedLook | undefined;
  readonly root: THREE.Group;
  readonly bounds: THREE.Box3;
  readonly dispose: () => void;
}

const hasNoShadowAncestor = (obj: THREE.Object3D): boolean => {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if ((cur.userData as { ashfoxCastShadow?: boolean } | undefined)?.ashfoxCastShadow === false)
      return true;
  }
  return false;
};

const configureStructureScene = (scene: THREE.Object3D, clipPlanes: THREE.Plane[] | null): void => {
  scene.traverse((obj) => {
    if (!isThreeMesh(obj)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const anyTransparent = mats.some((m) => m.transparent);
    obj.castShadow = !anyTransparent && !hasNoShadowAncestor(obj);
    obj.receiveShadow = true;
    if (anyTransparent) obj.renderOrder = 2;
    for (const mat of mats) {
      if (!clipPlanes) continue;
      mat.clippingPlanes = clipPlanes;
      mat.clipShadows = true;
    }
  });
};

/** True when `options` clip geometry rather than rendering a GLB baked at `options.clipY`. */
export const needsStructureClipPlane = (options: StructureSceneBuildOptions): boolean =>
  options.clipY !== undefined && options.bakedCutawayY !== options.clipY;

/** Selects the GLB and bake height for `options`, falling back to raw geometry on mismatch. */
export const resolveStructureSceneSource = (
  payload: StructureObservationPayload,
  options: StructureSceneBuildOptions,
): {
  readonly glb: Uint8Array;
  readonly bakedCutawayY: number | undefined;
  readonly clipY: number | undefined;
} => {
  const hasOverride = options.glb !== undefined;
  const candidateGlb = hasOverride ? options.glb! : payload.glb;
  const candidateBakedY = hasOverride ? options.bakedCutawayY : payload.bakedCutawayY;
  if (candidateBakedY !== undefined && candidateBakedY !== options.clipY) {
    if (payload.bakedCutawayY === undefined && hasOverride) {
      return { glb: payload.glb, bakedCutawayY: undefined, clipY: options.clipY };
    }
    const requested = options.clipY === undefined ? 'uncut' : `cutaway ${options.clipY}`;
    throw new Error(
      `Cannot render ${requested}: structure GLB is baked at cutaway ${candidateBakedY}`,
    );
  }
  return { glb: candidateGlb, bakedCutawayY: candidateBakedY, clipY: options.clipY };
};

/** Loads a canonical structure `.glb` scene for observation sheets and the dev viewer. */
export const buildStructureScene = async (
  payload: StructureObservationPayload,
  options: StructureSceneBuildOptions = {},
): Promise<StructureSceneHandle> => {
  const source = resolveStructureSceneSource(payload, options);
  const gltf = await parseGlbBytes(reviveTransportBytes(source.glb));
  prepareAshfoxTemplate(gltf.scene);
  const twilight = options.twilight ?? false;
  const clipPlanes = needsStructureClipPlane(source)
    ? [new THREE.Plane(new THREE.Vector3(0, -1, 0), source.clipY! - 0.05)]
    : null;
  configureStructureScene(gltf.scene, clipPlanes);
  const floraTimeUniform = { value: 0 };
  const floraClones = new Map<THREE.Material, THREE.Material>();
  bindChunkFloraMeshes(gltf.scene, floraTimeUniform, floraClones);
  const root = new THREE.Group();
  root.name = 'ashfoxStructureScene';
  root.add(gltf.scene);
  const disposables: (() => void)[] = [
    () => {
      for (const m of floraClones.values()) m.dispose();
      floraClones.clear();
      releaseFloraDepthMaterials(floraTimeUniform);
      disposeGlbTree(gltf.scene);
    },
  ];
  // A section opens rooms to look into, so the rooms it cuts through keep all their lamps.
  const ceiling = payload.rooms
    .filter((room) => room.from[1] < (source.clipY ?? Infinity))
    .reduce((top, room) => Math.max(top, room.to[1]), source.clipY ?? Infinity);
  for (const light of payload.playableMeta.lights) {
    if (light.position[1] >= ceiling) continue;
    const point = new THREE.PointLight(light.color, light.intensity, light.radius);
    point.position.set(light.position[0], light.position[1], light.position[2]);
    root.add(point);
  }
  const [w, h, d] = payload.size;
  root.userData.ashfoxBlockOrigin = [-w / 2, 0, -d / 2];
  const bounds = computeRenderedSceneBounds(root);
  if (bounds.isEmpty()) {
    bounds.set(new THREE.Vector3(-w / 2, 0, -d / 2), new THREE.Vector3(w / 2, h, d / 2));
  }
  if (options.dioramaBase ?? source.clipY === undefined) {
    root.add(
      createObservationDiorama(
        payload.surfaces,
        payload.size,
        payload.isTree,
        payload.playableMeta,
        twilight,
        disposables,
      ),
    );
  }
  root.updateMatrixWorld(true);
  return {
    look: glbLook(gltf),
    root,
    bounds,
    dispose: () => {
      for (const fn of disposables) fn();
    },
  };
};
