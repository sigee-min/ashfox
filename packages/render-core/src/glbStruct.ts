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
import { appendWarmPointLights } from './structStage';
import { isThreeMesh, isThreeStandardMaterial } from './threeGuards';

type PlayableMeta = StructureProduct['playableMeta'];
type FloorMeta = StructureProduct['grid']['floors'][number];
type RoomMeta = StructureProduct['grid']['rooms'][number];

const TWILIGHT_EMISSIVE_BOOST = 2.75;

export interface StructureObservationSlice {
  readonly label: string;
  readonly cutY: number;
  readonly glb?: Uint8Array;
}

export interface StructureObservationPayload {
  readonly surfaces: StructureProduct['surfaces'];
  readonly id: string;
  readonly isTree: boolean;
  readonly size: readonly [number, number, number];
  readonly glb: Uint8Array;
  readonly playableMeta: PlayableMeta;
  readonly floors: readonly FloorMeta[];
  readonly rooms: readonly RoomMeta[];
  readonly cutSlices?: readonly StructureObservationSlice[];
}

export interface StructureSceneBuildOptions {
  readonly glb?: Uint8Array;
  readonly twilight?: boolean;
  readonly interiorFill?: boolean;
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
    const ud = cur.userData as { ashfoxCastShadow?: boolean } | undefined;
    if (ud?.ashfoxCastShadow === false) return true;
  }
  return false;
};

const configureStructureMaterial = (
  mat: THREE.Material,
  twilight: boolean,
  clipPlanes: THREE.Plane[] | null,
): void => {
  if (clipPlanes) mat.clippingPlanes = clipPlanes;
  if (!twilight || !isThreeStandardMaterial(mat)) return;
  const e = mat.emissive;
  if (e.r + e.g + e.b > 0) mat.emissiveIntensity = TWILIGHT_EMISSIVE_BOOST;
};

const configureStructureGlbScene = (
  scene: THREE.Object3D,
  twilight: boolean,
  clipPlanes: THREE.Plane[] | null,
): void => {
  scene.traverse((obj) => {
    if (!isThreeMesh(obj)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const anyTransparent = mats.some((m) => m.transparent);
    obj.castShadow = !anyTransparent && !hasNoShadowAncestor(obj);
    obj.receiveShadow = true;
    if (anyTransparent) obj.renderOrder = 2;
    for (const mat of mats) configureStructureMaterial(mat, twilight, clipPlanes);
  });
};

/** Loads a canonical structure `.glb` scene for observation sheets and the dev viewer. */
export const buildStructureScene = async (
  payload: StructureObservationPayload,
  options: StructureSceneBuildOptions = {},
): Promise<StructureSceneHandle> => {
  const gltf = await parseGlbBytes(reviveTransportBytes(options.glb ?? payload.glb));
  prepareAshfoxTemplate(gltf.scene);
  const clipPlanes =
    options.clipY !== undefined && options.glb === undefined
      ? [new THREE.Plane(new THREE.Vector3(0, -1, 0), options.clipY - 0.05)]
      : null;
  configureStructureGlbScene(gltf.scene, options.twilight ?? false, clipPlanes);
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
  appendWarmPointLights(root, payload.playableMeta, options);
  const [w, h, d] = payload.size;
  const bounds = computeRenderedSceneBounds(root);
  if (bounds.isEmpty()) {
    bounds.set(new THREE.Vector3(-w / 2, 0, -d / 2), new THREE.Vector3(w / 2, h, d / 2));
  }
  const attachDiorama =
    options.dioramaBase ?? (options.clipY === undefined && !options.interiorFill);
  if (attachDiorama) {
    root.add(
      createObservationDiorama(
        payload.surfaces,
        payload.size,
        payload.isTree,
        payload.playableMeta,
        options.twilight ?? false,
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
