import type {
  AshfoxWorldChunkHandle,
  AshfoxWorldManifest,
  AshfoxWorldNavGraph,
  AshfoxWorldPathResult,
  AshfoxWorldVerticalSpan,
} from './worldTypes';
import { runWorldNavSearch } from './worldQuery';

export interface AshfoxSubSpanRecord {
  readonly cellIdx: number;
  readonly walkable: boolean;
  readonly portal: boolean;
  readonly road: boolean;
  readonly skyAccess: number;
  readonly floorY: number;
  readonly ceilingY: number;
}

export interface AshfoxSubChunkData {
  readonly subRes: number;
  readonly byCell: ReadonlyMap<number, readonly AshfoxSubSpanRecord[]>;
}

const MIN_HEADROOM_M = 1.5;

/** Decodes sparse per-chunk `.sub.bin` (`ASUB` v1) subterranean vertical spans. */
export function decodeAshfoxSubSpans(
  bytes: Uint8Array | undefined,
): AshfoxSubChunkData | undefined {
  if (!bytes || bytes.byteLength < 12) return undefined;
  if (bytes[0] !== 65 || bytes[1] !== 83 || bytes[2] !== 85 || bytes[3] !== 66) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  const subRes = view.getUint16(6, true);
  const spanCount = view.getUint32(8, true);
  if (version !== 1 || subRes <= 0 || bytes.byteLength < 12 + spanCount * 12) return undefined;
  const byCell = new Map<number, AshfoxSubSpanRecord[]>();
  for (let i = 0; i < spanCount; i += 1) {
    const off = 12 + i * 12;
    const cellIdx = view.getUint16(off, true);
    const flags = bytes[off + 2] ?? 0;
    const skyAccess = (bytes[off + 3] ?? 0) / 255;
    const floorY = view.getFloat32(off + 4, true);
    const ceilingY = view.getFloat32(off + 8, true);
    const rec: AshfoxSubSpanRecord = {
      cellIdx,
      walkable: (flags & 1) !== 0,
      portal: (flags & 2) !== 0,
      road: (flags & 4) !== 0,
      skyAccess,
      floorY,
      ceilingY,
    };
    const bucket = byCell.get(cellIdx);
    if (bucket) bucket.push(rec);
    else byCell.set(cellIdx, [rec]);
  }
  return { subRes, byCell };
}

function sampleChunkSurfaceHeight(
  chunk: AshfoxWorldChunkHandle | undefined,
  manifest: AshfoxWorldManifest,
  wx: number,
  wz: number,
): number | undefined {
  const hf = chunk?.heightField;
  if (!chunk || !hf || hf.samplesPerAxis <= 0 || hf.spacing <= 0) return undefined;
  const halfSz = manifest.size * 0.5;
  const ox = -halfSz + chunk.cx * manifest.chunkSize;
  const oz = -halfSz + chunk.cz * manifest.chunkSize;
  const fx = (wx - ox) / hf.spacing - 0.5;
  const fz = (wz - oz) / hf.spacing - 0.5;
  const maxI = hf.samplesPerAxis - 1;
  const x0 = Math.max(0, Math.min(maxI, Math.floor(fx)));
  const z0 = Math.max(0, Math.min(maxI, Math.floor(fz)));
  const x1 = Math.min(maxI, x0 + 1);
  const z1 = Math.min(maxI, z0 + 1);
  const tx = Math.max(0, Math.min(1, fx - x0));
  const tz = Math.max(0, Math.min(1, fz - z0));
  const s = hf.samplesPerAxis;
  const h00 = hf.heights[z0 * s + x0]!;
  const h10 = hf.heights[z0 * s + x1]!;
  const h01 = hf.heights[z1 * s + x0]!;
  const h11 = hf.heights[z1 * s + x1]!;
  return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
}

function pickBestSubSpan(
  records: readonly AshfoxSubSpanRecord[] | undefined,
  refY: number,
  requireWalkable: boolean,
): AshfoxSubSpanRecord | undefined {
  if (!records) return undefined;
  let best: AshfoxSubSpanRecord | undefined;
  let bestScore = Infinity;
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i]!;
    if (r.ceilingY - r.floorY < MIN_HEADROOM_M) continue;
    if (requireWalkable && !r.walkable) continue;
    const inside = refY >= r.floorY - 0.8 && refY <= r.ceilingY + 0.35;
    const score = (inside ? 0 : 1000) + Math.abs(r.floorY - refY);
    if (score < bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return best;
}

function readChunkSubCell(
  chunk: AshfoxWorldChunkHandle | undefined,
  manifest: AshfoxWorldManifest,
  wx: number,
  wz: number,
): readonly AshfoxSubSpanRecord[] | undefined {
  const sub = chunk?.subData;
  if (!chunk || !sub || sub.subRes <= 0) return undefined;
  const halfSz = manifest.size * 0.5;
  const ox = -halfSz + chunk.cx * manifest.chunkSize;
  const oz = -halfSz + chunk.cz * manifest.chunkSize;
  const lx = Math.max(
    0,
    Math.min(sub.subRes - 1, Math.floor(((wx - ox) / manifest.chunkSize) * sub.subRes)),
  );
  const lz = Math.max(
    0,
    Math.min(sub.subRes - 1, Math.floor(((wz - oz) / manifest.chunkSize) * sub.subRes)),
  );
  return sub.byCell.get(lz * sub.subRes + lx);
}

function pickLocalSubSpan(
  chunk: AshfoxWorldChunkHandle | undefined,
  manifest: AshfoxWorldManifest,
  wx: number,
  wz: number,
  refY: number,
  surfaceY: number | undefined,
  requireWalkable: boolean,
): AshfoxSubSpanRecord | undefined {
  const sub = pickBestSubSpan(readChunkSubCell(chunk, manifest, wx, wz), refY, requireWalkable);
  if (!sub) return undefined;
  const insideSub = refY >= sub.floorY - 0.8 && refY <= sub.ceilingY - 0.3;
  const closerSub =
    surfaceY === undefined || Math.abs(sub.floorY - refY) <= Math.abs(surfaceY - refY);
  return insideSub || closerSub ? sub : undefined;
}

/** Samples surface or subterranean vertical span nearest `refY`. */
export function sampleSubVerticalSpanAt(
  chunk: AshfoxWorldChunkHandle | undefined,
  manifest: AshfoxWorldManifest,
  wx: number,
  wz: number,
  refY: number,
  requireWalkable = false,
): AshfoxWorldVerticalSpan | undefined {
  const surfaceY = sampleChunkSurfaceHeight(chunk, manifest, wx, wz);
  const sub = pickLocalSubSpan(chunk, manifest, wx, wz, refY, surfaceY, requireWalkable);
  if (sub) {
    return {
      floorY: sub.floorY,
      ceilingY: sub.ceilingY,
      subterranean: true,
      skyAccess: sub.skyAccess,
    };
  }
  if (surfaceY === undefined) return undefined;
  return { floorY: surfaceY, ceilingY: Infinity, subterranean: false, skyAccess: 1 };
}

/** Returns surface height when `refY` is omitted, or nearest walkable floor layer at `refY`. */
export function queryChunkHeightAt(
  chunk: AshfoxWorldChunkHandle | undefined,
  manifest: AshfoxWorldManifest,
  wx: number,
  wz: number,
  refY?: number,
): number | undefined {
  if (refY === undefined) return sampleChunkSurfaceHeight(chunk, manifest, wx, wz);
  return sampleSubVerticalSpanAt(chunk, manifest, wx, wz, refY, true)?.floorY;
}

/** Checks surface nav walkability or subterranean span walkability near `refY`. */
export function queryChunkWalkableAt(
  chunk: AshfoxWorldChunkHandle | undefined,
  manifest: AshfoxWorldManifest,
  wx: number,
  wz: number,
  refY?: number,
): boolean | undefined {
  if (!chunk) return undefined;
  if (refY !== undefined) {
    const span = sampleSubVerticalSpanAt(chunk, manifest, wx, wz, refY, false);
    if (span?.subterranean) {
      const sub = pickBestSubSpan(readChunkSubCell(chunk, manifest, wx, wz), refY, false);
      return Boolean(sub?.walkable && sub.ceilingY - sub.floorY >= MIN_HEADROOM_M);
    }
  }
  const navRes = chunk.meta.navRes ?? 0;
  if (!chunk.navBytes || navRes <= 0) return undefined;
  const halfSz = manifest.size * 0.5;
  const ox = -halfSz + chunk.cx * manifest.chunkSize;
  const oz = -halfSz + chunk.cz * manifest.chunkSize;
  const gx = Math.max(
    0,
    Math.min(navRes - 1, Math.floor(((wx - ox) / manifest.chunkSize) * navRes)),
  );
  const gz = Math.max(
    0,
    Math.min(navRes - 1, Math.floor(((wz - oz) / manifest.chunkSize) * navRes)),
  );
  const bit = gz * navRes + gx;
  return ((chunk.navBytes[bit >> 3]! >> (bit & 7)) & 1) === 1;
}

/** Computes `[0, 1]` subterranean camera factor from active chunk vertical span. */
export function computeSubterraneanCameraFactor(
  chunk: AshfoxWorldChunkHandle | undefined,
  manifest: AshfoxWorldManifest,
  x: number,
  y: number,
  z: number,
): number {
  const surfaceY = sampleChunkSurfaceHeight(chunk, manifest, x, z);
  const span = pickLocalSubSpan(chunk, manifest, x, z, y, surfaceY, false);
  if (!span || y > span.ceilingY + 0.5) return 0;
  return Math.max(0, Math.min(1, 1 - span.skyAccess));
}

function nearestNode3D(
  graph: AshfoxWorldNavGraph,
  pt: readonly [number, number, number],
): string | undefined {
  let bestId: string | undefined;
  let bestD = Infinity;
  for (const n of graph.nodes) {
    const d = Math.hypot(
      n.position[0] - pt[0],
      (n.position[1] - pt[1]) * 2.5,
      n.position[2] - pt[2],
    );
    if (d < bestD) {
      bestD = d;
      bestId = n.id;
    }
  }
  return bestId;
}

/** Runs A-star and Dijkstra over `navGraph` supporting 2D `[x, z]` and 3D `[x, y, z]` endpoints. */
export function findWorldPathMultiLayer(
  graph: AshfoxWorldNavGraph | undefined,
  fromPt: readonly [number, number] | readonly [number, number, number],
  toPt: readonly [number, number] | readonly [number, number, number],
): AshfoxWorldPathResult {
  if (fromPt.length === 2 && toPt.length === 2) {
    return runWorldNavSearch(graph, fromPt, toPt);
  }
  if (!graph || graph.nodes.length === 0) {
    return { found: false, totalCost: 0, nodeIds: [], waypoints: [] };
  }
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const resolveEnd = (pt: readonly [number, number] | readonly [number, number, number]) => {
    if (pt.length === 3) {
      const id = nearestNode3D(graph, pt);
      return id ? byId.get(id)! : graph.nodes[0]!;
    }
    const r = runWorldNavSearch(graph, pt, pt);
    return r.nodeIds[0] ? byId.get(r.nodeIds[0])! : graph.nodes[0]!;
  };
  const sNode = resolveEnd(fromPt);
  const gNode = resolveEnd(toPt);
  const res = runWorldNavSearch(
    graph,
    [sNode.position[0], sNode.position[2]],
    [gNode.position[0], gNode.position[2]],
  );
  if (fromPt.length === 2 && toPt.length === 2) return res;
  // Exact 3D endpoint lock when distinct surface/subterranean nodes share XZ coordinates.
  return runNavFromIds(graph, sNode.id, gNode.id);
}

function runNavFromIds(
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
  const queue: [number, string][] = [[0, startId]];
  while (queue.length > 0) {
    queue.sort((a, b) => a[0] - b[0]);
    const [curD, cur] = queue.shift()!;
    if (curD > (dist.get(cur) ?? Infinity)) continue;
    if (cur === goalId) break;
    for (const edge of adj.get(cur) ?? []) {
      const nd = curD + edge.cost;
      if (nd < (dist.get(edge.to) ?? Infinity)) {
        dist.set(edge.to, nd);
        prev.set(edge.to, cur);
        queue.push([nd, edge.to]);
      }
    }
  }
  if (!dist.has(goalId)) return { found: false, totalCost: 0, nodeIds: [], waypoints: [] };
  const ids: string[] = [];
  for (let step: string | undefined = goalId; step; step = prev.get(step)) ids.push(step);
  ids.reverse();
  return {
    found: true,
    totalCost: dist.get(goalId)!,
    nodeIds: ids,
    waypoints: ids.map((id) => byId.get(id)!.position),
  };
}
