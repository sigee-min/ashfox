import type { WorldProduct } from '@ashfox/engine-core';
import * as THREE from 'three';
import { resolveRelUrl } from '../../../library/sdk/three/v185/helpers';
import {
  deduplicateWorldMaterials,
  initPartTextures,
} from '../../../library/sdk/three/v185/worldFlora';
import { getWorldLighting } from '../../../library/sdk/three/v185/worldLights';
import type {
  AshfoxWorldLightEnclosure,
  AshfoxWorldNightLight,
} from '../../../library/sdk/three/v185/worldTypes';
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

type Vec3 = readonly [number, number, number];

/** A box in the structure output frame (`.structure.json` bounds and zones). */
interface FrameBox {
  readonly from: Vec3;
  readonly to: Vec3;
}

const isVec3 = (value: unknown): value is Vec3 =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((component: unknown) => typeof component === 'number' && Number.isFinite(component));

const frameBox = (from: unknown, to: unknown): FrameBox | null =>
  isVec3(from) && isVec3(to) ? { from, to } : null;

const boxHolds = ({ from, to }: FrameBox, [x, y, z]: Vec3): boolean =>
  x >= Math.min(from[0], to[0]) &&
  x <= Math.max(from[0], to[0]) &&
  y >= Math.min(from[1], to[1]) &&
  y <= Math.max(from[1], to[1]) &&
  z >= Math.min(from[2], to[2]) &&
  z <= Math.max(from[2], to[2]);

const boxVolume = ({ from, to }: FrameBox): number =>
  Math.abs((to[0] - from[0]) * (to[1] - from[1]) * (to[2] - from[2]));

/** A declared zone of a `.structure.json`; any zone not marked `enclosed: false` is enclosed. */
interface FrameZone {
  readonly box: FrameBox;
  readonly enclosed: boolean;
}

/** Declared zones (smallest first) and the building shell a runtime-mounted fixture may sit in. */
const fixtureZones = (playable: object): { zones: FrameZone[]; shell: FrameBox | null } => {
  const meta = playable as {
    zones?: unknown;
    bounds?: { min?: unknown; max?: unknown };
  };
  const zones = (Array.isArray(meta.zones) ? meta.zones : [])
    .map((zone: unknown): FrameZone | null => {
      if (typeof zone !== 'object' || zone === null) return null;
      const { from, to, enclosed } = zone as {
        from?: unknown;
        to?: unknown;
        enclosed?: unknown;
      };
      const box = frameBox(from, to);
      return box ? { box, enclosed: enclosed !== false } : null;
    })
    .filter((zone): zone is FrameZone => zone !== null)
    .sort((a, b) => boxVolume(a.box) - boxVolume(b.box));
  return { zones, shell: frameBox(meta.bounds?.min, meta.bounds?.max) };
};

/**
 * World box a viewer must stand in for a runtime-mounted fixture's reserved indoor slot — the
 * runtime twin of the compiler's `lightEnclosure`. The smallest declared zone holding the fixture
 * decides first: an open zone (a porch) gives no enclosure, so the fixture ranks like any outdoor
 * light, and an enclosed zone bounds it. Only a fixture in no zone falls back to the building
 * shell; one outside the shell too, or a meta without bounds, gets no enclosure.
 */
const placedEnclosure = (
  matrix: THREE.Matrix4,
  local: Vec3,
  zones: readonly FrameZone[],
  shell: FrameBox | null,
): AshfoxWorldLightEnclosure | undefined => {
  const zone = zones.find(({ box }) => boxHolds(box, local));
  if (zone && !zone.enclosed) return undefined;
  const box = zone?.box ?? shell;
  if (!box || !boxHolds(box, local)) return undefined;
  const world = new THREE.Box3();
  for (let corner = 0; corner < 8; corner += 1) {
    world.expandByPoint(
      new THREE.Vector3(
        corner & 1 ? box.to[0] : box.from[0],
        corner & 2 ? box.to[1] : box.from[1],
        corner & 4 ? box.to[2] : box.from[2],
      ).applyMatrix4(matrix),
    );
  }
  return { min: world.min.toArray(), max: world.max.toArray() };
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
  const { zones, shell } = fixtureZones(playable);
  const lights: AshfoxWorldNightLight[] = playable.lights
    .filter(isMountedFixture)
    .map((fixture) => {
      const point = new THREE.Vector3(...fixture.position).applyMatrix4(holder.matrix);
      const hearth = fixture.kind === 'hearth';
      const enclosure = placedEnclosure(holder.matrix, fixture.position, zones, shell);
      return {
        id: `${placement.settlement}/${placement.alias}/${fixture.id}`,
        sourceKind: 'building',
        fixture: 'interior',
        position: [point.x, point.y, point.z],
        color: fixture.color,
        intensity: fixture.intensity,
        radius: fixture.radius,
        ...(hearth ? { shadow: true, flicker: 0.1 } : {}),
        ...(enclosure ? { enclosure } : {}),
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
