import * as THREE from 'three';
import { readAshfoxLodMeta, readLodDistances } from './helpers';
import { ENCOUNTER_SEED_MIX, ENCOUNTER_XORSHIFT } from './tuning';
import { isWorldWaterMesh } from './worldFlora';
import type {
  AshfoxWorldChunkMeta,
  AshfoxWorldEncounterRoll,
  AshfoxWorldHeightBinFormat,
  AshfoxWorldHeightFieldData,
  AshfoxWorldManifest,
  AshfoxWorldNavGraph,
  AshfoxWorldPathResult,
} from './worldTypes';

const WORLD_LOD_SCRATCH = new THREE.Vector3();

interface HorizonTileEntry {
  readonly geometry: THREE.BufferGeometry;
  readonly out: Uint32Array;
  readonly groups: Map<string, number[]>;
}

function classifyHorizonMesh(
  mesh: THREE.Mesh,
  isWater: boolean,
  rootInv: THREE.Matrix4,
  origin: number,
  cs: number,
): HorizonTileEntry | null {
  const srcIndex = mesh.geometry.index;
  if (!srcIndex) return null;
  const toRoot = rootInv.clone().multiply(mesh.matrixWorld);
  const pos = mesh.geometry.getAttribute('position');
  const eps = 1e-3 * cs;
  const v = new THREE.Vector3();
  const cellOf = (i: number): [number, number] => {
    v.fromBufferAttribute(pos, i).applyMatrix4(toRoot);
    return [v.x, v.z];
  };
  const groups = new Map<string, number[]>();
  for (let t = 0; t < srcIndex.count; t += 3) {
    const a = srcIndex.getX(t);
    const b = srcIndex.getX(t + 1);
    const c = srcIndex.getX(t + 2);
    const pts = [cellOf(a), cellOf(b), cellOf(c)];
    const cx = Math.floor(((pts[0]![0] + pts[1]![0] + pts[2]![0]) / 3 - origin) / cs);
    const cz = Math.floor(((pts[0]![1] + pts[1]![1] + pts[2]![1]) / 3 - origin) / cs);
    const inside = pts.every(
      ([x, z]) =>
        x >= origin + cx * cs - eps &&
        x <= origin + (cx + 1) * cs + eps &&
        z >= origin + cz * cs - eps &&
        z <= origin + (cz + 1) * cs + eps,
    );
    if (!inside && !isWater) {
      throw new Error(
        `World horizon triangle ${t / 3} crosses chunk c_${cx}_${cz}; recompile the world`,
      );
    }
    const key = inside ? `${cx}_${cz}` : '__outer';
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
  manifest: AshfoxWorldManifest,
): { refresh(loaded: ReadonlySet<string>): void; dispose(): void } {
  const entries: HorizonTileEntry[] = [];
  horizon.updateMatrixWorld(true);
  const rootInv = horizon.matrixWorld.clone().invert();
  const origin = -manifest.size / 2;
  const cs = manifest.chunkSize;
  horizon.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !m.geometry.index) return;
    const entry = classifyHorizonMesh(m, isWorldWaterMesh(o), rootInv, origin, cs);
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

function resolveChunkLodTier(obj: THREE.Object3D): number | null {
  const ud = obj.userData as { ashfoxTier?: unknown; ashfoxLod?: unknown } | undefined;
  if (ud?.ashfoxTier === 0 || ud?.ashfoxTier === 1 || ud?.ashfoxTier === 2) return ud.ashfoxTier;
  const raw = ud?.ashfoxLod;
  if (raw === 0 || raw === 1 || raw === 2) return raw;
  if (typeof raw === 'string') {
    const sm = /^(?:LOD)?([0-2])$/i.exec(raw.trim());
    if (sm) return Number(sm[1]);
  }
  if (raw && typeof raw === 'object') {
    const t = (raw as { tier?: unknown }).tier;
    if (t === 0 || t === 1 || t === 2) return t;
  }
  const m = /^c_.*_LOD([0-2])$/i.exec(obj.name);
  return m ? Number(m[1]) : null;
}

export function buildChunkLodGroup(root: THREE.Object3D): THREE.LOD | undefined {
  const tiers: { tier: number; obj: THREE.Object3D; parent: THREE.Object3D }[] = [];
  const seenTiers = new Set<number>();
  root.traverse((obj) => {
    const tier = resolveChunkLodTier(obj);
    if (tier === null || !obj.parent || seenTiers.has(tier)) return;
    const hasExplicit = (obj.userData as { ashfoxLod?: unknown } | undefined)?.ashfoxLod !== undefined;
    if (hasExplicit && obj.parent !== root && obj.parent.parent !== root) return;
    seenTiers.add(tier);
    tiers.push({ tier, obj, parent: obj.parent });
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

export function decodeAshfoxHeightField(
  bytes: Uint8Array | undefined,
  fmt: AshfoxWorldHeightBinFormat,
): AshfoxWorldHeightFieldData | undefined {
  const count = fmt.samplesPerAxis * fmt.samplesPerAxis;
  if (!bytes || bytes.byteLength < count * 2) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const heights = new Float32Array(count);
  const span = fmt.decodeMax - fmt.decodeMin;
  for (let i = 0; i < count; i += 1) {
    heights[i] = fmt.decodeMin + (view.getUint16(i * 2, true) / 65535) * span;
  }
  return { samplesPerAxis: fmt.samplesPerAxis, spacing: fmt.spacing, heights };
}

export function updateChunkLodByBounds(
  lod: THREE.LOD,
  meta: AshfoxWorldChunkMeta,
  worldRoot: THREE.Object3D,
  camera: THREE.Camera,
): void {
  const levels = lod.levels;
  if (levels.length < 2) return;
  worldRoot.updateWorldMatrix(true, false);
  const p = worldRoot.worldToLocal(camera.getWorldPosition(WORLD_LOD_SCRATCH));
  const dx = Math.max(meta.boundsMin[0] - p.x, 0, p.x - meta.boundsMax[0]);
  const dy = Math.max(meta.boundsMin[1] - p.y, 0, p.y - meta.boundsMax[1]);
  const dz = Math.max(meta.boundsMin[2] - p.z, 0, p.z - meta.boundsMax[2]);
  const dist = Math.hypot(dx, dy, dz) / ((camera as THREE.PerspectiveCamera).zoom || 1);
  let current = 0;
  for (let i = 1; i < levels.length; i += 1) {
    const lv = levels[i]!;
    const d = lv.object.visible ? lv.distance - lv.distance * lv.hysteresis : lv.distance;
    if (dist >= d) current = i;
    else break;
  }
  levels.forEach((lv, i) => {
    lv.object.visible = i === current;
  });
}

export function fetchOptBytes(
  fetchFn: typeof fetch | undefined,
  url: string,
): Promise<Uint8Array | undefined> {
  if (!fetchFn) return Promise.resolve(undefined);
  return fetchFn(url)
    .then((r) => (r.ok ? r.arrayBuffer().then((b) => new Uint8Array(b)) : undefined))
    .catch(() => undefined);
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
  if (start.id === goal.id) {
    return { found: true, totalCost: 0, nodeIds: [start.id], waypoints: [start.position] };
  }
  const adj = new Map<string, { to: string; cost: number }[]>();
  for (const e of graph.edges) {
    (adj.get(e.from) ?? adj.set(e.from, []).get(e.from)!).push({ to: e.to, cost: e.cost });
    (adj.get(e.to) ?? adj.set(e.to, []).get(e.to)!).push({ to: e.from, cost: e.cost });
  }
  const dist = new Map<string, number>([[start.id, 0]]);
  const prev = new Map<string, string>();
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const heapC = [0];
  const heapId = [start.id];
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
    if (cur === goal.id) break;
    for (const edge of adj.get(cur) ?? []) {
      const nd = curD + edge.cost;
      if (nd < (dist.get(edge.to) ?? Infinity)) {
        dist.set(edge.to, nd);
        prev.set(edge.to, cur);
        pushHeap(nd, edge.to);
      }
    }
  }
  if (!dist.has(goal.id)) return { found: false, totalCost: 0, nodeIds: [], waypoints: [] };
  const ids: string[] = [];
  let step: string | undefined = goal.id;
  while (step) {
    ids.push(step);
    step = prev.get(step);
  }
  ids.reverse();
  return {
    found: true,
    totalCost: dist.get(goal.id)!,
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
