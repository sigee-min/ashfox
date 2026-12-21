import * as THREE from 'three';
import { ENCOUNTER_SEED_MIX, ENCOUNTER_XORSHIFT } from '../../spec/runtime';
import { attachLodTiers } from './helpers';
import {
  computeBoundsWorldDistance,
  DEFAULT_LOD_SYMMETRIC_HYSTERESIS,
  isLodTierResident,
  resolveLodErrors,
  selectLodTierByProjectedError,
  stepLodTransition,
  type LodTransitionOptions,
  type LodTransitionSnapshot,
} from './lodTransition';
import { isWorldWaterMesh } from './worldWaterMount';
import type {
  AshfoxWorldChunkMeta,
  AshfoxWorldEncounterRoll,
  AshfoxWorldManifest,
  AshfoxWorldNavGraph,
  AshfoxWorldPathResult,
} from './worldTypes';

const LOD_DISTANCES_SCRATCH: number[] = [];
const LOD_ERRORS_SCRATCH: number[] = [];
const LOD_RESIDENT_SCRATCH: boolean[] = [];

interface HorizonTileEntry {
  readonly geometry: THREE.BufferGeometry;
  readonly out: Uint32Array;
  readonly groups: Map<string, number[]>;
}

function axisChunkOwner(
  minU: number,
  maxU: number,
  avgU: number,
  normalU: number,
  origin: number,
  cs: number,
  eps: number,
): number {
  const k = Math.round((avgU - origin) / cs);
  const plane = origin + k * cs;
  if (maxU - minU <= eps * 2 && Math.abs(avgU - plane) <= eps) {
    // A side face lying on a chunk plane belongs to the solid voxel on its -normal side.
    if (normalU > 0.5) return k - 1;
    if (normalU < -0.5) return k;
  }
  return Math.floor((avgU - origin) / cs);
}

function classifyHorizonTriangle(
  pts: readonly (readonly [number, number])[],
  normal: readonly [number, number],
  origin: number,
  cs: number,
  chunksPerAxis: number,
  eps: number,
  isWater: boolean,
  triIndex: number,
): string {
  const minX = Math.min(pts[0]![0], pts[1]![0], pts[2]![0]);
  const maxX = Math.max(pts[0]![0], pts[1]![0], pts[2]![0]);
  const minZ = Math.min(pts[0]![1], pts[1]![1], pts[2]![1]);
  const maxZ = Math.max(pts[0]![1], pts[1]![1], pts[2]![1]);
  const avgX = (pts[0]![0] + pts[1]![0] + pts[2]![0]) / 3;
  const avgZ = (pts[0]![1] + pts[1]![1] + pts[2]![1]) / 3;
  const cx = axisChunkOwner(minX, maxX, avgX, normal[0], origin, cs, eps);
  const cz = axisChunkOwner(minZ, maxZ, avgZ, normal[1], origin, cs, eps);
  const isInner = cx >= 0 && cx < chunksPerAxis && cz >= 0 && cz < chunksPerAxis;
  // River bank-tuck shifts corners by up to 0.25 m; keep inner water tucked corners on their chunk.
  const tol = isWater && isInner ? Math.max(eps, 0.3) : eps;
  const inside =
    minX >= origin + cx * cs - tol &&
    maxX <= origin + (cx + 1) * cs + tol &&
    minZ >= origin + cz * cs - tol &&
    maxZ <= origin + (cz + 1) * cs + tol;
  if (!inside && !isWater) {
    throw new Error(
      `World horizon triangle ${triIndex} crosses chunk c_${cx}_${cz}; recompile the world`,
    );
  }
  return inside && isInner ? `${cx}_${cz}` : '__outer';
}

function resolveTriangleNormalXZ(
  nrm: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined,
  normalMatrix: THREE.Matrix3,
  a: number,
  b: number,
  c: number,
  va: THREE.Vector3,
  vb: THREE.Vector3,
  vc: THREE.Vector3,
  scratchA: THREE.Vector3,
  scratchB: THREE.Vector3,
): readonly [number, number] {
  if (nrm) {
    scratchA
      .fromBufferAttribute(nrm, a)
      .add(scratchB.fromBufferAttribute(nrm, b))
      .add(scratchB.fromBufferAttribute(nrm, c))
      .applyMatrix3(normalMatrix);
  } else {
    scratchA.subVectors(vb, va).cross(scratchB.subVectors(vc, va));
  }
  const len = scratchA.length();
  return len > 1e-8 ? [scratchA.x / len, scratchA.z / len] : [0, 0];
}

function classifyHorizonMesh(
  mesh: THREE.Mesh,
  isWater: boolean,
  rootInv: THREE.Matrix4,
  origin: number,
  cs: number,
  chunksPerAxis: number,
): HorizonTileEntry | null {
  const srcIndex = mesh.geometry.index;
  if (!srcIndex) return null;
  const toRoot = rootInv.clone().multiply(mesh.matrixWorld);
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(toRoot);
  const pos = mesh.geometry.getAttribute('position');
  const nrm = mesh.geometry.getAttribute('normal');
  const maxScale = Math.max(Math.abs(toRoot.elements[0]!), Math.abs(toRoot.elements[10]!));
  const quantEps = pos.normalized ? (maxScale / 32767) * 0.6 : 0;
  const eps = Math.max(1e-3 * cs, quantEps);
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const scratchA = new THREE.Vector3();
  const scratchB = new THREE.Vector3();
  const groups = new Map<string, number[]>();
  for (let t = 0; t < srcIndex.count; t += 3) {
    const a = srcIndex.getX(t);
    const b = srcIndex.getX(t + 1);
    const c = srcIndex.getX(t + 2);
    va.fromBufferAttribute(pos, a).applyMatrix4(toRoot);
    vb.fromBufferAttribute(pos, b).applyMatrix4(toRoot);
    vc.fromBufferAttribute(pos, c).applyMatrix4(toRoot);
    const normalXZ = resolveTriangleNormalXZ(
      nrm,
      normalMatrix,
      a,
      b,
      c,
      va,
      vb,
      vc,
      scratchA,
      scratchB,
    );
    const key = classifyHorizonTriangle(
      [
        [va.x, va.z],
        [vb.x, vb.z],
        [vc.x, vc.z],
      ],
      normalXZ,
      origin,
      cs,
      chunksPerAxis,
      eps,
      isWater,
      t / 3,
    );
    let g = groups.get(key);
    if (!g) {
      g = [];
      groups.set(key, g);
    }
    g.push(a, b, c);
  }
  const geometry = mesh.geometry.clone();
  mesh.geometry = geometry;
  const out = new Uint32Array(srcIndex.count);
  geometry.setIndex(new THREE.BufferAttribute(out, 1));
  return { geometry, out, groups };
}

export function bindHorizonTiles(
  horizon: THREE.Object3D,
  manifest: Pick<AshfoxWorldManifest, 'size' | 'chunkSize'>,
): { refresh(loaded: ReadonlySet<string>): void; dispose(): void } {
  const entries: HorizonTileEntry[] = [];
  horizon.updateMatrixWorld(true);
  const rootInv = horizon.matrixWorld.clone().invert();
  const origin = -manifest.size / 2;
  const cs = manifest.chunkSize;
  const chunksPerAxis = Math.round(manifest.size / cs);
  horizon.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !m.geometry.index) return;
    const entry = classifyHorizonMesh(m, isWorldWaterMesh(o), rootInv, origin, cs, chunksPerAxis);
    if (entry) entries.push(entry);
  });
  if (entries.length === 0) throw new Error('World horizon has no indexed mesh');
  return {
    refresh(loaded) {
      for (const e of entries) {
        let w = 0;
        for (const [key, g] of e.groups) {
          if (loaded.has(key)) continue;
          e.out.set(g, w);
          w += g.length;
        }
        e.geometry.setDrawRange(0, w);
        e.geometry.index!.needsUpdate = true;
      }
    },
    dispose() {
      for (const e of entries) e.geometry.dispose();
    },
  };
}

export function buildChunkLodGroup(root: THREE.Object3D): THREE.LOD | undefined {
  return attachLodTiers(root, { dedupeTiers: true });
}

export function updateChunkLodByBounds(
  lod: THREE.LOD,
  meta: AshfoxWorldChunkMeta,
  worldRoot: THREE.Object3D,
  camera: THREE.Camera,
  options?: LodTransitionOptions,
): LodTransitionSnapshot | undefined {
  const levels = lod.levels;
  if (levels.length < 2) return undefined;
  const worldDist = computeBoundsWorldDistance(meta, worldRoot, camera);
  LOD_DISTANCES_SCRATCH.length = levels.length;
  LOD_RESIDENT_SCRATCH.length = levels.length;
  let current = 0;
  let hysteresis = DEFAULT_LOD_SYMMETRIC_HYSTERESIS;
  for (let i = 0; i < levels.length; i += 1) {
    const lv = levels[i]!;
    LOD_DISTANCES_SCRATCH[i] = lv.distance;
    LOD_RESIDENT_SCRATCH[i] = options?.resident?.[i] ?? isLodTierResident(lv.object);
    if (lv.object.visible) current = i;
    if (i === 1 && lv.hysteresis > 0) hysteresis = lv.hysteresis;
  }
  resolveLodErrors(meta.lodErrors, LOD_DISTANCES_SCRATCH, LOD_ERRORS_SCRATCH);
  const desired = selectLodTierByProjectedError(
    LOD_ERRORS_SCRATCH,
    camera,
    meta,
    worldRoot,
    current,
    {
      quality: options?.quality,
      renderer: options?.renderer,
      viewportHeightPx: options?.viewportHeightPx,
      hysteresis,
    },
  );
  const snapshot = stepLodTransition(lod, desired, LOD_RESIDENT_SCRATCH, options);
  const host = lod.parent;
  if (host) {
    for (const child of host.children) {
      const ud = child.userData as { ashfoxRole?: unknown; cullDistanceM?: unknown } | undefined;
      if (ud?.ashfoxRole !== 'flora_ground') continue;
      const cullM = typeof ud?.cullDistanceM === 'number' ? ud.cullDistanceM : 132;
      child.visible = worldDist <= cullM;
    }
  }
  return snapshot;
}

export async function fetchSidecarBytes(
  fetchFn: typeof fetch | undefined,
  url: string,
  label: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!fetchFn) throw new Error(`Missing fetchFn for world ${label} sidecar: ${url}`);
  const res = await fetchFn(url, signal ? { signal } : undefined);
  if (!res.ok) throw new Error(`Failed to fetch world ${label} sidecar (${res.status}): ${url}`);
  return new Uint8Array(await res.arrayBuffer());
}

export function runWorldNavSearch(
  graph: AshfoxWorldNavGraph | undefined,
  fromXZ: readonly [number, number],
  toXZ: readonly [number, number],
): AshfoxWorldPathResult {
  if (!graph || graph.nodes.length === 0) {
    return { found: false, totalCost: 0, nodeIds: [], waypoints: [] };
  }
  const nearest = (pt: readonly [number, number]) => {
    let best = graph.nodes[0]!;
    let bestD = Infinity;
    for (const n of graph.nodes) {
      const d = Math.hypot(n.position[0] - pt[0], n.position[2] - pt[1]);
      if (d < bestD) {
        bestD = d;
        best = n;
      }
    }
    return best;
  };
  const start = nearest(fromXZ);
  const goal = nearest(toXZ);
  return runWorldNavSearchByIds(graph, start.id, goal.id);
}

export function runWorldNavSearchByIds(
  graph: AshfoxWorldNavGraph,
  startId: string,
  goalId: string,
): AshfoxWorldPathResult {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  if (startId === goalId) {
    const n = byId.get(startId);
    return { found: true, totalCost: 0, nodeIds: [startId], waypoints: n ? [n.position] : [] };
  }
  const adj = new Map<string, { to: string; cost: number }[]>();
  for (const e of graph.edges) {
    (adj.get(e.from) ?? adj.set(e.from, []).get(e.from)!).push({ to: e.to, cost: e.cost });
    (adj.get(e.to) ?? adj.set(e.to, []).get(e.to)!).push({ to: e.from, cost: e.cost });
  }
  const dist = new Map<string, number>([[startId, 0]]);
  const prev = new Map<string, string>();
  const heapC = [0];
  const heapId = [startId];
  const pushHeap = (c: number, id: string): void => {
    let i = heapC.length;
    heapC.push(c);
    heapId.push(id);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapC[p]! <= c) break;
      heapC[i] = heapC[p]!;
      heapId[i] = heapId[p]!;
      i = p;
    }
    heapC[i] = c;
    heapId[i] = id;
  };
  const popHeap = (): [number, string] => {
    const tc = heapC[0]!;
    const tid = heapId[0]!;
    const lc = heapC.pop()!;
    const lid = heapId.pop()!;
    if (heapC.length > 0) {
      let i = 0;
      const n = heapC.length;
      while (true) {
        let best = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && heapC[l]! < lc) best = l;
        if (r < n && heapC[r]! < (best === i ? lc : heapC[l]!)) best = r;
        if (best === i) break;
        heapC[i] = heapC[best]!;
        heapId[i] = heapId[best]!;
        i = best;
      }
      heapC[i] = lc;
      heapId[i] = lid;
    }
    return [tc, tid];
  };
  while (heapC.length > 0) {
    const [curD, cur] = popHeap();
    if (curD > (dist.get(cur) ?? Infinity)) continue;
    if (cur === goalId) break;
    for (const edge of adj.get(cur) ?? []) {
      const nd = curD + edge.cost;
      if (nd < (dist.get(edge.to) ?? Infinity)) {
        dist.set(edge.to, nd);
        prev.set(edge.to, cur);
        pushHeap(nd, edge.to);
      }
    }
  }
  if (!dist.has(goalId)) return { found: false, totalCost: 0, nodeIds: [], waypoints: [] };
  const ids: string[] = [];
  let step: string | undefined = goalId;
  while (step) {
    ids.push(step);
    step = prev.get(step);
  }
  ids.reverse();
  return {
    found: true,
    totalCost: dist.get(goalId)!,
    nodeIds: ids,
    waypoints: ids.map((id) => byId.get(id)!.position),
  };
}

export function rollWorldEncounterFromManifest(
  manifest: AshfoxWorldManifest,
  zoneName: string,
  seed: number,
  timeOfDay: 'day' | 'night' | 'any',
): AshfoxWorldEncounterRoll | null {
  const zone = (manifest.zones ?? []).find((z) => z.name === zoneName);
  const pool = (zone?.encounter?.entries ?? []).filter(
    (e) => timeOfDay === 'any' || e.time === 'any' || e.time === timeOfDay,
  );
  const spawns = zone?.spawnPoints ?? [];
  if (!zone || pool.length === 0 || spawns.length === 0) return null;
  let s = (Math.floor(seed) ^ ENCOUNTER_SEED_MIX) >>> 0;
  if (s === 0) s = ENCOUNTER_SEED_MIX;
  const [xa, xb, xc] = ENCOUNTER_XORSHIFT;
  const next = (): number => {
    s = (s ^ (s << xa)) >>> 0;
    s = (s ^ (s >>> xb)) >>> 0;
    s = (s ^ (s << xc)) >>> 0;
    return s / 4294967296;
  };
  let total = 0;
  for (const e of pool) total += e.weight;
  let pick = next() * total;
  let chosen = pool[pool.length - 1]!;
  for (const e of pool) {
    if (pick < e.weight) {
      chosen = e;
      break;
    }
    pick -= e.weight;
  }
  const span = Math.max(0, chosen.countMax - chosen.countMin);
  const raw = chosen.countMin + Math.floor(next() * (span + 1));
  const desired = (chosen.crowd ?? 0) > 0 ? chosen.crowd! : raw;
  const maxActive = zone.encounter?.maxActive ?? 0;
  const count = Math.max(1, maxActive > 0 ? Math.min(maxActive, desired) : desired);
  return {
    model: chosen.model,
    count,
    position: spawns[Math.floor(next() * spawns.length)]!,
  };
}
