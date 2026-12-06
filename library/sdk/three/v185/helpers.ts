import * as THREE from 'three';
import { ANIM_CULL_DISTANCE, DEFAULT_LOD_DISTANCES } from './tuning';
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

export interface AshfoxLodMeta {
  readonly distances?: readonly number[];
  readonly hysteresis?: number;
}

export function readAshfoxLodMeta(obj: THREE.Object3D): AshfoxLodMeta | undefined {
  const ud = obj.userData as
    | { ashfoxLod?: unknown; ashfox?: { lod?: AshfoxLodMeta } }
    | undefined;
  const direct = ud?.ashfoxLod;
  if (direct && typeof direct === 'object') return direct as AshfoxLodMeta;
  return ud?.ashfox?.lod;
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

export function animLodInterval(root: THREE.Object3D, cameraPos: THREE.Vector3 | undefined): number {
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

export function buildLodGroup(root: THREE.Object3D): THREE.LOD | undefined {
  const tiers: { tier: number; obj: THREE.Object3D; parent: THREE.Object3D }[] = [];
  root.traverse((obj) => {
    const m = /_LOD([0-9]+)$/i.exec(obj.name);
    if (m && obj.parent) tiers.push({ tier: Number(m[1]), obj, parent: obj.parent });
  });
  if (tiers.length < 2) return undefined;
  tiers.sort((a, b) => a.tier - b.tier);
  let owner: THREE.Object3D | null = tiers[0]!.parent;
  while (owner && owner !== root && !readAshfoxLodMeta(owner)) {
    owner = owner.parent;
  }
  const dists = readLodDistances(owner ?? root);
  const lod = new THREE.LOD();
  lod.name = root.name ? `${root.name}_lod` : 'ashfox_lod';
  const host = tiers[0]!.parent;
  tiers.forEach((t, i) => {
    lod.addLevel(t.obj, dists[t.tier] ?? dists[i] ?? i * 25);
  });
  host.add(lod);
  return lod;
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

export function collectAnchors(
  root: THREE.Object3D,
  hooks?: AshfoxHooksDoc,
): Record<string, THREE.Object3D> {
  const anchors: Record<string, THREE.Object3D> = {};
  root.traverse((obj) => {
    const hook = (obj.userData as { ashfox?: { hook?: { kind?: string; id?: string } } })?.ashfox
      ?.hook;
    if (hook?.kind === 'anchor' && hook.id) anchors[hook.id] = obj;
    else if (obj.name.startsWith('anchor_')) anchors[obj.name.slice(7)] = obj;
  });
  for (const decl of hooks?.anchors ?? []) {
    if (!anchors[decl.id]) {
      throw new Error(
        `ashfox: ${root.name || 'asset'} has no GLB node "anchor_${decl.id}"; anchors resolve only from the exported GLB nodes`,
      );
    }
  }
  return anchors;
}

export function resolveSocketMount(
  anchors: Record<string, THREE.Object3D>,
  socket: string,
): THREE.Object3D {
  const mount = anchors[socket];
  if (!mount) {
    throw new Error(`Unknown socket "${socket}": the rig declares no anchor or socket with that id.`);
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

function uniqueBoneZone(hitzones: readonly AshfoxHitZone[], bone: string): AshfoxHitZone | undefined {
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
      hzUd?.ashfox?.hitzone?.id ?? (cur.name.startsWith('hitzone_') ? cur.name.slice(8) : undefined);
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
