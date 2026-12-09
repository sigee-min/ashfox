import type { WorldProduct } from '@ashfox/engine-core';
import * as THREE from 'three';
import { resolveRelUrl } from '../../../library/sdk/three/v185/helpers';
import {
  deduplicateWorldMaterials,
  initPartTextures,
} from '../../../library/sdk/three/v185/worldFlora';
import { getWorldLighting } from '../../../library/sdk/three/v185/worldLights';
import type { AshfoxWorldNightLight } from '../../../library/sdk/three/v185/worldTypes';
import { bindWorldRootPom } from '../../../library/sdk/three/v185/worldWaterPom';

const INTERIOR_PROP_CULL_M = 64;

export type SettlementPlacement = Pick<
  WorldProduct['settlements'][number]['placements'][number],
  'structure' | 'settlement' | 'alias' | 'position' | 'facingDeg'
>;

export interface SettlementLoadOptions {
  readonly signal?: AbortSignal;
  readonly structures?: Readonly<Record<string, string>>;
  readonly renderer?: THREE.WebGLRenderer;
  readonly loadGlb: (
    url: string,
    opts?: {
      readonly signal?: AbortSignal;
      readonly onProgress?: (p: number) => void;
    },
  ) => Promise<{ readonly scene: THREE.Object3D }>;
}

interface InteriorPropRef {
  readonly obj: THREE.Object3D;
  readonly pos: THREE.Vector3;
  readonly cullDistSq: number;
}

interface StructureTemplateEntry {
  readonly scene: THREE.Object3D;
  readonly playable: unknown;
}

const isInteriorPropsGroup = (obj: THREE.Object3D): boolean => {
  const ud = obj.userData as { ashfoxRole?: string } | undefined;
  return ud?.ashfoxRole === 'interior_props';
};

const addInteriorGroup = (obj: THREE.Object3D, list: InteriorPropRef[]): void => {
  const grpUd = obj.userData as {
    cullDistanceM?: number;
    ashfoxCastShadow?: boolean;
  };
  grpUd.ashfoxCastShadow = true;
  const rawDist =
    typeof grpUd.cullDistanceM === 'number' ? grpUd.cullDistanceM : INTERIOR_PROP_CULL_M;
  const dist = rawDist > 0 ? Math.min(INTERIOR_PROP_CULL_M, rawDist) : INTERIOR_PROP_CULL_M;
  list.push({
    obj,
    pos: obj.getWorldPosition(new THREE.Vector3()),
    cullDistSq: dist * dist,
  });
  obj.traverse((sub) => {
    const mesh = sub as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.ashfoxCastShadow = true;
  });
};

const registerStructureInteriorProps = (building: THREE.Object3D, root: THREE.Group): void => {
  building.updateMatrixWorld(true);
  const ud = root.userData as { __ashfoxInteriorProps?: InteriorPropRef[] };
  const list = (ud.__ashfoxInteriorProps ??= []);
  building.traverse((obj) => {
    if (isInteriorPropsGroup(obj)) addInteriorGroup(obj, list);
  });
};

const loadPlayableMeta = async (glbUrl: string, signal?: AbortSignal): Promise<unknown> => {
  const rawOrigin = typeof window !== 'undefined' ? window.location.href : '';
  const origin = /^https?:/i.test(rawOrigin) ? rawOrigin : 'http://127.0.0.1/';
  const u = new URL(glbUrl, origin);
  if (!u.pathname.endsWith('.glb')) return null;
  u.pathname = `${u.pathname.slice(0, -'.glb'.length)}.structure.json`;
  const res = await fetch(u.href, { signal });
  return res.ok ? res.json() : null;
};

type MountedFixture = Pick<
  AshfoxWorldNightLight,
  'id' | 'position' | 'color' | 'intensity' | 'radius'
> & {
  readonly kind: string;
};

const isMountedFixture = (value: unknown): value is MountedFixture => {
  if (typeof value !== 'object' || value === null) return false;
  const fixture: Partial<Record<keyof MountedFixture, unknown>> = value;
  return (
    typeof fixture.id === 'string' &&
    typeof fixture.kind === 'string' &&
    typeof fixture.color === 'string' &&
    /^#[0-9a-f]{6}$/i.test(fixture.color) &&
    typeof fixture.intensity === 'number' &&
    Number.isFinite(fixture.intensity) &&
    typeof fixture.radius === 'number' &&
    Number.isFinite(fixture.radius) &&
    Array.isArray(fixture.position) &&
    fixture.position.length === 3 &&
    fixture.position.every(
      (component: unknown) => typeof component === 'number' && Number.isFinite(component),
    )
  );
};

const registerMountedFixtures = (
  holder: THREE.Group,
  placement: SettlementPlacement,
  playable: unknown,
  root: THREE.Group,
): void => {
  const lighting = getWorldLighting(root);
  if (
    !lighting ||
    typeof playable !== 'object' ||
    playable === null ||
    !('lights' in playable) ||
    !Array.isArray(playable.lights)
  )
    return;
  holder.updateMatrix();
  const lights: AshfoxWorldNightLight[] = playable.lights
    .filter(isMountedFixture)
    .map((fixture) => {
      const point = new THREE.Vector3(...fixture.position).applyMatrix4(holder.matrix);
      const hearth = fixture.kind === 'hearth';
      return {
        id: `${placement.settlement}/${placement.alias}/${fixture.id}`,
        sourceKind: 'building',
        fixture: 'interior',
        position: [point.x, point.y, point.z],
        color: fixture.color,
        intensity: fixture.intensity,
        radius: fixture.radius,
        ...(hearth ? { shadow: true, flicker: 0.1 } : {}),
      };
    });
  lighting.addInteriorLights(lights);
};

const cloneInteriorOnlyNode = (
  tplRoot: THREE.Object3D,
  placement: SettlementPlacement,
  playable: unknown,
  root: THREE.Group,
): THREE.Group | null => {
  const interiorNodes: THREE.Object3D[] = [];
  const collectTopInterior = (obj: THREE.Object3D): void => {
    if (isInteriorPropsGroup(obj)) {
      interiorNodes.push(obj);
      return;
    }
    for (const child of obj.children) collectTopInterior(child);
  };
  collectTopInterior(tplRoot);
  if (interiorNodes.length === 0 && !playable) return null;
  const holder = new THREE.Group();
  holder.name = `structure_${placement.alias}`;
  holder.position.set(placement.position[0], placement.position[1], placement.position[2]);
  holder.rotation.y = THREE.MathUtils.degToRad(placement.facingDeg);
  holder.userData.placement = placement.alias;
  if (playable) {
    holder.userData.playable = playable;
    registerMountedFixtures(holder, placement, playable, root);
  }
  for (const node of interiorNodes) holder.add(node.clone(true));
  if (interiorNodes.length > 0) registerStructureInteriorProps(holder, root);
  return holder;
};

const loadStructureTemplates = async (
  ids: readonly string[],
  opts: SettlementLoadOptions,
  root: THREE.Group,
): Promise<Map<string, StructureTemplateEntry>> => {
  const rawOrigin = typeof window !== 'undefined' ? window.location.href : '';
  const baseUrl = /^https?:/i.test(rawOrigin) ? rawOrigin : 'http://127.0.0.1/';
  const entries = await Promise.all(
    ids.map(async (id): Promise<[string, StructureTemplateEntry]> => {
      const url = resolveRelUrl(opts.structures![id]!, baseUrl);
      const [gltf, playable] = await Promise.all([
        opts.loadGlb(url, { signal: opts.signal }),
        loadPlayableMeta(url, opts.signal),
      ]);
      bindWorldRootPom(gltf.scene, root);
      deduplicateWorldMaterials(gltf.scene, root);
      initPartTextures(gltf.scene, opts.renderer, root);
      return [id, { scene: gltf.scene, playable }];
    }),
  );
  return new Map(entries);
};

const groupPlacementsByStructure = (
  placements: readonly SettlementPlacement[],
  templates: ReadonlyMap<string, StructureTemplateEntry>,
): Map<string, SettlementPlacement[]> => {
  const byStructure = new Map<string, SettlementPlacement[]>();
  for (const p of placements) {
    if (!templates.has(p.structure)) continue;
    const list = byStructure.get(p.structure) ?? [];
    list.push(p);
    byStructure.set(p.structure, list);
  }
  return byStructure;
};

/** Loads settlement structure GLBs, mounting complete interior nodes and culling them at 64m. */
export const placeSettlementStructures = async (
  placements: readonly SettlementPlacement[],
  opts: SettlementLoadOptions,
  root: THREE.Group,
): Promise<THREE.Group> => {
  const group = new THREE.Group();
  group.name = 'settlement_structures';
  const ids = [...new Set(placements.map((p) => p.structure))].filter(
    (id) => opts.structures?.[id],
  );
  if (ids.length === 0) return group;
  const templates = await loadStructureTemplates(ids, opts, root);
  for (const [structureId, list] of groupPlacementsByStructure(placements, templates)) {
    const tpl = templates.get(structureId)!;
    for (const p of list) {
      const holder = cloneInteriorOnlyNode(tpl.scene, p, tpl.playable, root);
      if (holder) group.add(holder);
    }
  }
  return group;
};
