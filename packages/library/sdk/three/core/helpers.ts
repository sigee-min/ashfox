import type { GameFileWire } from '../../spec/gameManifest';
import * as THREE from 'three';
import { ANIM_CULL_DISTANCE, DEFAULT_LOD_DISTANCES } from '../../spec/runtime';
import { AshfoxEquipError } from './armor';
import type {
  AshfoxCameraTarget,
  AshfoxHitZone,
  AshfoxHooksDoc,
  AshfoxSpawnOptions,
} from './types';

export const CAM_SCRATCH = new THREE.Vector3();
const ACTOR_SCRATCH = new THREE.Vector3();
const HIT_SCRATCH = new THREE.Vector3();
const HITZONES_BY_PRIORITY = new WeakMap<readonly AshfoxHitZone[], readonly AshfoxHitZone[]>();

export function collectRootMeshes(root: THREE.Object3D): THREE.Mesh[] {
  const meshes: THREE.Mesh[] = [];
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) meshes.push(obj as THREE.Mesh);
  });
  return meshes;
}

export function resolveRelUrl(rel: string, base?: string): string {
  if (!base || /^[a-z]+:/i.test(rel) || rel.startsWith('/')) return rel;
  const q = base.indexOf('?');
  const h = base.indexOf('#');
  const cut = q >= 0 && h >= 0 ? Math.min(q, h) : Math.max(q, h);
  const clean = cut >= 0 ? base.slice(0, cut) : base;
  const query = q >= 0 ? base.slice(q, h > q ? h : base.length) : '';
  const idx = clean.lastIndexOf('/');
  const out = (idx >= 0 ? clean.slice(0, idx + 1) : '') + rel;
  return query && !out.includes('?') ? `${out}${query}` : out;
}

export function resolveWorldPos(target: AshfoxCameraTarget, out: THREE.Vector3): THREE.Vector3 {
  if (Array.isArray(target)) return out.set(target[0], target[1], target[2]);
  if ((target as { isObject3D?: boolean }).isObject3D) {
    const obj = target as THREE.Object3D;
    obj.updateWorldMatrix(true, false);
    return obj.getWorldPosition(out);
  }
  return target === out ? out : out.copy(target as THREE.Vector3);
}

/** Material userData the world atmosphere writes when it binds aerial haze (worldAtmo.ts). */
export interface AshfoxAerialMaterialState {
  __ashfoxBaseCompile?: THREE.Material['onBeforeCompile'];
  __ashfoxBaseKey?: THREE.Material['customProgramCacheKey'];
  __ashfoxAerialBound?: boolean;
  __ashfoxAerialSig?: string;
  __ashfoxCsm?: unknown;
}

/** Splits atmosphere binding state from a material's own userData so clones rebind cleanly. */
export function splitAerialMaterialState(userData: Record<string, unknown>): {
  readonly state: AshfoxAerialMaterialState;
  readonly baseData: Record<string, unknown>;
} {
  const {
    __ashfoxBaseCompile,
    __ashfoxBaseKey,
    __ashfoxAerialBound,
    __ashfoxAerialSig,
    __ashfoxCsm,
    ...baseData
  } = userData as AshfoxAerialMaterialState & Record<string, unknown>;
  return {
    state: {
      __ashfoxBaseCompile,
      __ashfoxBaseKey,
      __ashfoxAerialBound,
      __ashfoxAerialSig,
      __ashfoxCsm,
    },
    baseData,
  };
}

export interface AshfoxLodMeta {
  readonly distances?: readonly number[];
  readonly sphere?: readonly [number, number, number, number];
  readonly hysteresis?: number;
}

export function readAshfoxLodMeta(obj: THREE.Object3D): AshfoxLodMeta | undefined {
  const direct = (obj.userData as { ashfoxLod?: unknown } | undefined)?.ashfoxLod;
  return direct && typeof direct === 'object' ? (direct as AshfoxLodMeta) : undefined;
}

export function findAshfoxLodMeta(
  root: THREE.Object3D,
  preferred?: THREE.Object3D | null,
): AshfoxLodMeta | undefined {
  if (preferred) {
    const meta = readAshfoxLodMeta(preferred);
    if (meta) return meta;
  }
  const rootMeta = readAshfoxLodMeta(root);
  if (rootMeta) return rootMeta;
  let found: AshfoxLodMeta | undefined;
  root.traverse((obj) => {
    if (!found) found = readAshfoxLodMeta(obj);
  });
  return found;
}

export function readLodDistances(root: THREE.Object3D): readonly [number, number, number] {
  const raw = readAshfoxLodMeta(root)?.distances;
  return [
    raw?.[0] ?? DEFAULT_LOD_DISTANCES[0],
    raw?.[1] ?? DEFAULT_LOD_DISTANCES[1],
    raw?.[2] ?? DEFAULT_LOD_DISTANCES[2],
  ];
}

export function animLodInterval(
  root: THREE.Object3D,
  cameraPos: THREE.Vector3 | undefined,
): number {
  if (!cameraPos) return 1;
  root.updateWorldMatrix(true, false);
  const dist = root.getWorldPosition(ACTOR_SCRATCH).distanceTo(cameraPos);
  const [, d1, d2] = readLodDistances(root);
  const cull = d2 >= ANIM_CULL_DISTANCE ? d2 + 35 : ANIM_CULL_DISTANCE;
  if (dist >= cull) return 0;
  if (dist >= d2) return 4;
  if (dist >= d1) return 2;
  return 1;
}

export function attachLodTiers(
  root: THREE.Object3D,
  options?: { readonly dedupeTiers?: boolean; readonly preferTier0Meta?: boolean },
): THREE.LOD | undefined {
  const tiers: { tier: number; obj: THREE.Object3D; parent: THREE.Object3D }[] = [];
  const seenTiers = options?.dedupeTiers ? new Set<number>() : undefined;
  visitTierRoots(root, (obj, tier) => {
    if (!obj.parent || seenTiers?.has(tier)) return;
    seenTiers?.add(tier);
    tiers.push({ tier, obj, parent: obj.parent });
  });
  if (tiers.length < 2) return undefined;
  tiers.sort((a, b) => a.tier - b.tier);
  let owner: THREE.Object3D | null = tiers[0]!.parent;
  while (owner && owner !== root && !readAshfoxLodMeta(owner)) {
    owner = owner.parent;
  }
  const metaOwner =
    options?.preferTier0Meta && readAshfoxLodMeta(tiers[0]!.obj) ? tiers[0]!.obj : (owner ?? root);
  const lodMeta = readAshfoxLodMeta(metaOwner);
  const dists = readLodDistances(metaOwner);
  const hysteresis = typeof lodMeta?.hysteresis === 'number' ? lodMeta.hysteresis : 0.15;
  const lod = new THREE.LOD();
  lod.name = root.name ? `${root.name}_lod` : 'ashfox_lod';
  const host = tiers[0]!.parent;
  tiers.forEach((t, i) => {
    lod.addLevel(t.obj, dists[t.tier] ?? dists[i] ?? i * 25, hysteresis);
  });
  host.add(lod);
  return lod;
}

export function buildLodGroup(root: THREE.Object3D): THREE.LOD | undefined {
  return attachLodTiers(root, { preferTier0Meta: true });
}

export function holdPosedLod(lod: THREE.LOD | undefined, hold: boolean): void {
  if (!lod) return;
  for (const lv of lod.levels) {
    const ud = lv.object.userData as { ashfoxLodDistance?: number; ashfoxSkinned?: boolean };
    if (ud.ashfoxLodDistance === undefined) {
      ud.ashfoxLodDistance = lv.distance;
      let s = false;
      lv.object.traverse((o) => {
        if ((o as THREE.SkinnedMesh).isSkinnedMesh) s = true;
      });
      ud.ashfoxSkinned = s;
    }
    if (!ud.ashfoxSkinned) lv.distance = hold ? Infinity : ud.ashfoxLodDistance;
  }
}

interface AshfoxGenerationTracker {
  next(key: string): number;
  invalidate(key: string): void;
  invalidateMatching(predicate: (key: string) => boolean): void;
  invalidateAll(): void;
  isCurrent(key: string, token: number): boolean;
}

/** Monotonic keyed generation tracker (SSOT) for cancelling stale async equips, swaps, and decodes. */
export function createGenerationTracker(): AshfoxGenerationTracker {
  let seq = 0;
  let epoch = 0;
  const active = new Map<string, { readonly epoch: number; readonly seq: number }>();
  return {
    next(key) {
      seq += 1;
      active.set(key, { epoch, seq });
      return seq;
    },
    invalidate(key) {
      active.delete(key);
    },
    invalidateMatching(predicate) {
      for (const key of [...active.keys()]) {
        if (predicate(key)) active.delete(key);
      }
    },
    invalidateAll() {
      epoch += 1;
      active.clear();
    },
    isCurrent(key, token) {
      const entry = active.get(key);
      return entry !== undefined && entry.epoch === epoch && entry.seq === token;
    },
  };
}

export function collectAnchors(
  root: THREE.Object3D,
  hooks?: AshfoxHooksDoc,
): Record<string, THREE.Object3D> {
  const anchors: Record<string, THREE.Object3D> = Object.create(null);
  const visit = (obj: THREE.Object3D): void => {
    const hook = (obj.userData as { ashfox?: { hook?: { kind?: string; id?: string } } })?.ashfox
      ?.hook;
    // Exported anchors are empty nodes. Their children belong to mounted assets.
    if (hook?.kind !== 'anchor' || !hook.id) {
      for (const child of obj.children) visit(child);
      return;
    }
    if (anchors[hook.id])
      throw new Error(
        `ashfox: ${root.name || 'asset'} has ambiguous anchor "${hook.id}" on "${obj.name}".`,
      );
    anchors[hook.id] = obj;
  };
  visit(root);
  for (const decl of hooks?.anchors ?? []) {
    if (!Object.hasOwn(anchors, decl.id)) {
      throw new Error(
        `ashfox: ${root.name || 'asset'} has no GLB anchor "${decl.id}"; anchors resolve only from the exported GLB nodes`,
      );
    }
  }
  return anchors;
}

export function resolveSocketMount(
  anchors: Record<string, THREE.Object3D>,
  socket: string,
): THREE.Object3D {
  const mount = Object.hasOwn(anchors, socket) ? anchors[socket] : undefined;
  if (!mount) {
    throw new AshfoxEquipError(
      'equip.unknown-socket',
      `Unknown socket "${socket}": the rig declares no anchor or socket with that id.`,
      { socket },
    );
  }
  return mount;
}

function pointInHitZone(localPt: THREE.Vector3, hz: AshfoxHitZone): boolean {
  const dx = localPt.x - hz.center[0];
  const dy = localPt.y - hz.center[1];
  const dz = localPt.z - hz.center[2];
  if (hz.shape === 'sphere') {
    const r = hz.radius ?? 0.25;
    return dx * dx + dy * dy + dz * dz <= r * r + 1e-5;
  }
  if (hz.shape === 'capsule') {
    const r = hz.radius ?? 0.25;
    const half = Math.max(0, (hz.height ?? r * 2) * 0.5 - r);
    const cy = Math.max(-half, Math.min(half, dy));
    return dx * dx + (dy - cy) * (dy - cy) + dz * dz <= r * r + 1e-5;
  }
  const sz = hz.size ?? [0.5, 0.5, 0.5];
  return (
    Math.abs(dx) <= sz[0] * 0.5 + 1e-5 &&
    Math.abs(dy) <= sz[1] * 0.5 + 1e-5 &&
    Math.abs(dz) <= sz[2] * 0.5 + 1e-5
  );
}

function hitzonesByPriority(hitzones: readonly AshfoxHitZone[]): readonly AshfoxHitZone[] {
  let sorted = HITZONES_BY_PRIORITY.get(hitzones);
  if (!sorted) {
    sorted = [...hitzones].sort((a, b) => b.multiplier - a.multiplier);
    HITZONES_BY_PRIORITY.set(hitzones, sorted);
  }
  return sorted;
}

function uniqueBoneZone(
  hitzones: readonly AshfoxHitZone[],
  bone: string,
): AshfoxHitZone | undefined {
  let match: AshfoxHitZone | undefined;
  for (const h of hitzones) {
    if (h.bone !== bone) continue;
    if (match) return undefined;
    match = h;
  }
  return match;
}

export function matchHitZone(
  root: THREE.Object3D,
  hitzones: readonly AshfoxHitZone[] | undefined,
  collider: unknown,
): AshfoxHitZone | undefined {
  if (!hitzones || hitzones.length === 0) return undefined;
  if (typeof collider === 'string') {
    return hitzones.find(
      (h) =>
        h.id === collider ||
        h.bone === collider ||
        h.tag === collider ||
        `hitzone_${h.id}` === collider,
    );
  }
  if (!collider || typeof collider !== 'object') return undefined;
  const rec = collider as {
    object?: THREE.Object3D;
    point?: THREE.Vector3 | readonly [number, number, number];
    isObject3D?: boolean;
  };
  const obj = rec.object ?? (rec.isObject3D ? (collider as THREE.Object3D) : undefined);
  for (let cur: THREE.Object3D | null = obj ?? null; cur; cur = cur.parent) {
    const hzUd = cur.userData as { ashfox?: { hitzone?: { id?: string } }; ashfoxId?: string };
    const hid =
      hzUd?.ashfox?.hitzone?.id ??
      (cur.name.startsWith('hitzone_') ? cur.name.slice(8) : undefined);
    if (hid) {
      const hit = hitzones.find((h) => h.id === hid);
      if (hit) return hit;
    }
    const byBone = uniqueBoneZone(hitzones, hzUd?.ashfoxId ?? cur.name);
    if (byBone) return byBone;
    if (cur === root) break;
  }
  const pt = HIT_SCRATCH;
  if (Array.isArray(rec.point)) pt.set(rec.point[0], rec.point[1], rec.point[2]);
  else if (rec.point && 'x' in rec.point) pt.copy(rec.point as THREE.Vector3);
  else if (obj) {
    obj.updateWorldMatrix(true, false);
    obj.getWorldPosition(pt);
  } else return undefined;
  root.updateWorldMatrix(true, false);
  root.worldToLocal(pt);
  for (const h of hitzonesByPriority(hitzones)) {
    if (pointInHitZone(pt, h)) return h;
  }
  return undefined;
}

export function applySpawnTransform(
  root: THREE.Object3D,
  spawnOpts: AshfoxSpawnOptions | undefined,
): void {
  const p = spawnOpts?.position;
  const r = spawnOpts?.rotation;
  if (p) {
    if (Array.isArray(p)) root.position.set(p[0], p[1], p[2]);
    else root.position.copy(p as THREE.Vector3);
  }
  if (r) {
    if (Array.isArray(r)) root.rotation.set(r[0], r[1], r[2]);
    else root.rotation.copy(r as THREE.Euler);
  }
}

const EXCLUDED_WORLD_BOUNDS_RE = /^(?:world_horizon|ashfoxWorldSky|ashfoxWorldAtmosphere)/;

/** Resolves canonical LOD tier index (`0 | 1 | 2`) from `userData.ashfoxTier`. */
function resolveAshfoxLodTier(obj: THREE.Object3D): 0 | 1 | 2 | null {
  const tier = (obj.userData as { ashfoxTier?: unknown } | undefined)?.ashfoxTier;
  return tier === 0 || tier === 1 || tier === 2 ? tier : null;
}

/** Stop at the outermost tier. Its subtree belongs to that tier regardless of nested tags. */
function walkTemplateTiers(
  root: THREE.Object3D,
  visit: (obj: THREE.Object3D, tier: 0 | 1 | 2 | null) => boolean,
): void {
  const stack: THREE.Object3D[] = [root];
  while (stack.length > 0) {
    const obj = stack.pop()!;
    const tier = obj === root ? null : resolveAshfoxLodTier(obj);
    if (!visit(obj, tier) || tier !== null) continue;
    for (let i = obj.children.length - 1; i >= 0; i -= 1) stack.push(obj.children[i]!);
  }
}

export function visitTierRoots(
  root: THREE.Object3D,
  onTier: (obj: THREE.Object3D, tier: 0 | 1 | 2) => void,
): void {
  walkTemplateTiers(root, (obj, tier) => {
    if (tier !== null) onTier(obj, tier);
    return true;
  });
}

export function visitTemplateMeshes(
  root: THREE.Object3D,
  visit: (mesh: THREE.Mesh, offset: THREE.Matrix4) => void,
): void {
  root.updateMatrixWorld(true);
  const toRoot = root.matrixWorld.clone().invert();
  const source = (obj: THREE.Object3D) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) visit(mesh, toRoot.clone().multiply(mesh.matrixWorld));
  };
  walkTemplateTiers(root, (obj, tier) => {
    if (!obj.visible) return false;
    if (tier === null) source(obj);
    else if (tier === 0) obj.traverseVisible(source);
    return true;
  });
}

/** Sets initial LOD0 visibility on outermost canonical `ashfoxTier` tier roots. */
export function applyWorldInitialLod0(root: THREE.Object3D): void {
  visitTierRoots(root, (obj, tier) => {
    obj.visible = tier === 0;
  });
}

export interface WorldMetaView {
  readonly size?: number;
  readonly edge?: string;
  /** Metres from the origin of the world to the farthest ground it draws. */
  readonly reach?: number;
  readonly playableBounds?: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly cameraSpawn?: {
    readonly position: readonly [number, number, number];
    readonly target: readonly [number, number, number];
    readonly fovDeg: number;
    readonly minDistance: number;
    readonly maxDistance: number;
  };
}

export function computePlayableWorldBounds(root: THREE.Object3D): THREE.Box3 {
  const meta = (root.userData as { worldMeta?: WorldMetaView } | undefined)?.worldMeta;
  if (meta?.playableBounds) {
    const { min, max } = meta.playableBounds;
    return new THREE.Box3(
      new THREE.Vector3(min[0], min[1], min[2]),
      new THREE.Vector3(max[0], max[1], max[2]),
    );
  }
  const box = new THREE.Box3();
  const stack: THREE.Object3D[] = [root];
  root.updateMatrixWorld(true);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (EXCLUDED_WORLD_BOUNDS_RE.test(cur.name || '')) continue;
    const mesh = cur as THREE.Mesh;
    if (mesh.isMesh && mesh.geometry) {
      mesh.geometry.computeBoundingBox();
      if (mesh.geometry.boundingBox) {
        box.union(mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld));
      }
    }
    for (const child of cur.children) stack.push(child);
  }
  if (box.isEmpty() && typeof meta?.size === 'number') {
    const half = meta.size * 0.5;
    box.set(new THREE.Vector3(-half, -20, -half), new THREE.Vector3(half, 90, half));
  }
  return box;
}

export function computeWorldFrustumPlanes(root?: THREE.Object3D | null): {
  readonly near: number;
  readonly far: number;
  readonly size: number;
} {
  const meta = (root?.userData as { worldMeta?: WorldMetaView } | undefined)?.worldMeta;
  const size = typeof meta?.size === 'number' && meta.size > 0 ? meta.size : 0;
  let horizonRadius =
    meta?.reach ??
    (meta?.edge === 'ocean' ? Math.max(4200, size * 0.5 + 2048) : Math.max(128, size * 1.5));
  const horizon =
    root && typeof root.getObjectByName === 'function'
      ? root.getObjectByName('world_horizon')
      : undefined;
  if (horizon) {
    const hBox = new THREE.Box3().setFromObject(horizon);
    if (!hBox.isEmpty()) {
      horizonRadius = Math.max(
        horizonRadius,
        Math.hypot(
          Math.max(Math.abs(hBox.min.x), Math.abs(hBox.max.x)),
          Math.max(Math.abs(hBox.min.z), Math.abs(hBox.max.z)),
        ),
      );
    }
  }
  return { near: 0.25, far: Math.max(size * 6, horizonRadius * 1.25), size };
}

export const texSamplerSig = (t: THREE.Texture): string =>
  `${t.magFilter},${t.minFilter},${t.wrapS},${t.wrapT},${t.flipY ? 1 : 0}`;

/** Canonical view equivalence key: sampler, UV channel, transform, matrix behavior and color space. */
export const texViewSig = (t: THREE.Texture): string =>
  `${t.magFilter},${t.minFilter},${t.wrapS},${t.wrapT},${t.flipY ? 1 : 0},${t.anisotropy},${t.generateMipmaps ? 1 : 0},${t.premultiplyAlpha ? 1 : 0},${t.unpackAlignment}|${t.channel}|${t.repeat.x},${t.repeat.y},${t.offset.x},${t.offset.y},${t.center.x},${t.center.y},${t.rotation}|${t.matrixAutoUpdate ? '1' : `0:${t.matrix.elements.join(',')}`}|${t.colorSpace}`;

/**
 * A clone that compiles like its source. Three resets `defines` on a standard material, and copies
 * `userData` as JSON, which would serialize the textures held there.
 */
export const cloneSharingUserData = <T extends THREE.Material>(source: T): T => {
  const held = source.userData;
  source.userData = {};
  try {
    const copy = source.clone() as T;
    copy.userData = { ...held };
    if (source.defines) copy.defines = { ...source.defines };
    return copy;
  } finally {
    source.userData = held;
  }
};

export async function verifyGameBytes(bytes: ArrayBuffer, file: GameFileWire) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (
    bytes.byteLength !== file.byteLength ||
    Array.from(hash, (n) => n.toString(16).padStart(2, '0')).join('') !== file.sha256
  )
    throw new Error('Game file integrity mismatch: ' + file.path);
}
