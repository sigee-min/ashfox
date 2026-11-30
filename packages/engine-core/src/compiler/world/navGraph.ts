import { round2 } from '@ashfox/internal-contracts';
import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldCompiledZone,
  WorldHeightfield,
  WorldNavEdge,
  WorldNavGraph,
  WorldNavNode,
  WorldProduct,
} from './contract';
import { sampleVoxelColumnElevation } from './noise';
import { isPointOnBridgeDeck } from './poi';

export interface WorldPathResult {
  readonly found: boolean;
  readonly totalCost: number;
  readonly nodeIds: readonly string[];
  readonly waypoints: readonly (readonly [number, number, number])[];
}

const isCellBlockedByBuilding = (
  wx: number,
  wz: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean => {
  for (const s of settlements) {
    for (const p of s.placements) {
      if (
        Math.abs(wx - p.position[0]) <= p.footprint[0] * 0.5 &&
        Math.abs(wz - p.position[2]) <= p.footprint[1] * 0.5
      ) {
        return true;
      }
    }
  }
  return false;
};

const isPointWalkable = (product: WorldProduct, wx: number, wz: number): boolean => {
  if (isCellBlockedByBuilding(wx, wz, product.settlements)) return false;
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  const idx = gz * hf.gridSize + gx;
  if (hf.roadMask[idx]! > 0.45 || hf.cavePortalMask[idx] === 1) return true;
  if (product.bridges.some((b) => isPointOnBridgeDeck(b, wx, wz))) return true;
  if (hf.waterLevel[idx]! >= hf.heights[idx]! + 0.05 || hf.heights[idx]! <= hf.seaLevel)
    return false;
  return hf.normals[idx * 3 + 1]! >= 0.72;
};

/** Encodes a bit-packed 2.5D chunk walkability mask (`chunks/c_<cx>_<cz>.nav.bin`). */
export const encodeChunkNavBin = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): { readonly navRes: number; readonly bytes: Uint8Array } => {
  const navRes = Math.min(64, Math.max(8, product.heightfield.chunkQuads));
  const step = product.heightfield.chunkSize / navRes;
  const bits = navRes * navRes;
  const bytes = new Uint8Array(Math.ceil(bits / 8));
  for (let z = 0; z < navRes; z += 1) {
    const wz = originZ + (z + 0.5) * step;
    for (let x = 0; x < navRes; x += 1) {
      if (isPointWalkable(product, originX + (x + 0.5) * step, wz)) {
        const bitIdx = z * navRes + x;
        bytes[bitIdx >> 3]! |= 1 << (bitIdx & 7);
      }
    }
  }
  return { navRes, bytes };
};

const isWalkableLink = (
  hf: WorldHeightfield,
  settlements: readonly WorldCompiledSettlement[],
  bridges: readonly WorldCompiledBridge[],
  ax: number,
  az: number,
  bx: number,
  bz: number,
): boolean => {
  const span = Math.hypot(bx - ax, bz - az);
  if (span <= 1e-3) return true;
  const steps = Math.max(2, Math.ceil(span / Math.max(1, hf.cellSize)));
  const half = hf.size * 0.5;
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const wx = ax + (bx - ax) * t;
    const wz = az + (bz - az) * t;
    if (isCellBlockedByBuilding(wx, wz, settlements)) return false;
    const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
    const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
    const idx = gz * hf.gridSize + gx;
    if (
      hf.roadMask[idx]! > 0.35 ||
      hf.cavePortalMask[idx] === 1 ||
      bridges.some((b) => isPointOnBridgeDeck(b, wx, wz))
    )
      continue;
    if (hf.waterLevel[idx]! >= hf.heights[idx]! + 0.05 || hf.normals[idx * 3 + 1]! < 0.72)
      return false;
  }
  return true;
};

const isNavBend = (
  prev: readonly [number, number, number],
  cur: readonly [number, number, number],
  next: readonly [number, number, number],
): boolean => {
  const ax = cur[0] - prev[0];
  const ay = cur[1] - prev[1];
  const az = cur[2] - prev[2];
  const bx = next[0] - cur[0];
  const by = next[1] - cur[1];
  const bz = next[2] - cur[2];
  const la = Math.hypot(ax, ay, az);
  const lb = Math.hypot(bx, by, bz);
  if (la < 1e-4 || lb < 1e-4) return false;
  return (ax * bx + ay * by + az * bz) / (la * lb) < 0.995;
};

const appendRoadChain = (
  r: WorldCompiledRoad,
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  const lastIdx = r.points.length - 1;
  let prevId: string | null = null;
  let prevPos: readonly [number, number, number] | null = null;
  for (let i = 0; i <= lastIdx; i += 1) {
    const pt = r.points[i]!;
    const distFromPrev = prevPos ? Math.hypot(pt[0] - prevPos[0], pt[2] - prevPos[2]) : 0;
    const keep =
      i === 0 ||
      i === lastIdx ||
      distFromPrev >= 32 ||
      (prevPos !== null && isNavBend(prevPos, pt, r.points[i + 1]!));
    if (!keep) continue;
    const id = `road:${r.name}:${i}`;
    const pos: readonly [number, number, number] = [round2(pt[0]), round2(pt[1]), round2(pt[2])];
    nodes.push({ id, kind: 'junction', position: pos });
    if (prevId && prevPos) {
      const cost = round2(Math.hypot(pos[0] - prevPos[0], pos[2] - prevPos[2]));
      edges.push({ from: prevId, to: id, cost, kind: 'road' });
    }
    prevId = id;
    prevPos = pos;
  }
};

const appendCaveChain = (
  c: WorldCompiledCave,
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  if (c.segments.length === 0) return;
  let prevId: string | null = null;
  let prevPos: readonly [number, number, number] | null = null;
  const lastIdx = c.segments.length - 1;
  for (let i = 0; i <= lastIdx; i += 1) {
    const seg = c.segments[i]!;
    const nextBreak = i < lastIdx && Boolean(c.segments[i + 1]!.breakBefore);
    const keep =
      i === 0 ||
      i === lastIdx ||
      Boolean(seg.breakBefore) ||
      nextBreak ||
      (prevPos !== null && isNavBend(prevPos, seg.center, c.segments[i + 1]!.center));
    if (!keep) continue;
    const id =
      i === 0 ? `cave:${c.name}:in` : i === lastIdx ? `cave:${c.name}:end` : `cave:${c.name}:${i}`;
    const pos: readonly [number, number, number] = [
      round2(seg.center[0]),
      round2(seg.center[1]),
      round2(seg.center[2]),
    ];
    nodes.push({ id, kind: 'cave', position: pos });
    if (!seg.breakBefore && prevId && prevPos) {
      const cost = round2(
        Math.hypot(pos[0] - prevPos[0], pos[1] - prevPos[1], pos[2] - prevPos[2]),
      );
      edges.push({ from: prevId, to: id, cost, kind: 'cave' });
    }
    prevId = id;
    prevPos = pos;
  }
};

const appendRoadAndCaveGraph = (
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
  caves: readonly WorldCompiledCave[],
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  for (const r of roads) appendRoadChain(r, nodes, edges);
  for (const b of bridges) {
    nodes.push({ id: `bridge:${b.name}`, kind: 'bridge', position: b.position });
  }
  for (const c of caves) appendCaveChain(c, nodes, edges);
};

const isSameCave = (a: WorldNavNode, b: WorldNavNode): boolean =>
  a.kind === 'cave' && b.kind === 'cave' && a.id.split(':')[1] === b.id.split(':')[1];

const isSurfaceAccessibleNode = (hf: WorldHeightfield, n: WorldNavNode): boolean => {
  if (n.kind !== 'cave') return true;
  const surfaceY = sampleVoxelColumnElevation(
    hf.heights,
    hf.gridSize,
    hf.size,
    hf.chunkSize,
    n.position[0],
    n.position[2],
  );
  return Math.abs(n.position[1] - surfaceY) <= 2.5;
};

const tryConnectNavPair = (
  hf: WorldHeightfield,
  settlements: readonly WorldCompiledSettlement[],
  bridges: readonly WorldCompiledBridge[],
  a: WorldNavNode,
  b: WorldNavNode,
  edges: WorldNavEdge[],
): void => {
  if (isSameCave(a, b) || !isSurfaceAccessibleNode(hf, a) || !isSurfaceAccessibleNode(hf, b)) {
    return;
  }
  const dist = Math.hypot(b.position[0] - a.position[0], b.position[2] - a.position[2]);
  const limit = a.kind === 'bridge' || b.kind === 'bridge' ? 72 : 48;
  if (
    dist > limit ||
    !isWalkableLink(
      hf,
      settlements,
      bridges,
      a.position[0],
      a.position[2],
      b.position[0],
      b.position[2],
    )
  )
    return;
  edges.push({
    from: a.id,
    to: b.id,
    cost: round2(dist),
    kind: a.kind === 'bridge' || b.kind === 'bridge' ? 'bridge' : 'trail',
  });
};

const appendProximityEdges = (
  hf: WorldHeightfield,
  settlements: readonly WorldCompiledSettlement[],
  bridges: readonly WorldCompiledBridge[],
  nodes: readonly WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      tryConnectNavPair(hf, settlements, bridges, nodes[i]!, nodes[j]!, edges);
    }
  }
};

/** Builds hierarchical navigation waypoint graph connecting settlements, roads, bridges, caves, landmarks, and zones. */
export const compileNavGraph = (
  hf: WorldHeightfield,
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
  caves: readonly WorldCompiledCave[],
  landmarks: readonly WorldCompiledLandmark[],
  zones: readonly WorldCompiledZone[],
): WorldNavGraph => {
  const nodes: WorldNavNode[] = [
    ...settlements.map((s) => ({
      id: `settlement:${s.name}`,
      kind: 'settlement' as const,
      position: [s.at[0], s.padElevation, s.at[1]] as const,
    })),
    ...landmarks.map((lm) => ({
      id: `landmark:${lm.name}`,
      kind: 'landmark' as const,
      position: lm.position,
    })),
    ...zones.map((z) => ({
      id: `zone:${z.name}`,
      kind: 'zone' as const,
      position: z.spawnPoints[0] ?? ([z.bounds.centerX, hf.seaLevel, z.bounds.centerZ] as const),
    })),
  ];
  const edges: WorldNavEdge[] = [];
  appendRoadAndCaveGraph(roads, bridges, caves, nodes, edges);
  appendProximityEdges(hf, settlements, bridges, nodes, edges);
  return { nodes, edges };
};

const nearestNavNode = (
  nodes: readonly WorldNavNode[],
  pos: readonly [number, number],
): WorldNavNode | null => {
  let best: WorldNavNode | null = null;
  let bestD = Infinity;
  for (const n of nodes) {
    const d = Math.hypot(n.position[0] - pos[0], n.position[2] - pos[1]);
    if (d < bestD) {
      bestD = d;
      best = n;
    }
  }
  return best;
};

const buildAdjacency = (graph: WorldNavGraph) => {
  const nodeMap = new Map<string, WorldNavNode>(graph.nodes.map((n) => [n.id, n]));
  const adj = new Map<string, { readonly id: string; readonly cost: number }[]>();
  for (const n of graph.nodes) adj.set(n.id, []);
  for (const e of graph.edges) {
    adj.get(e.from)?.push({ id: e.to, cost: e.cost });
    adj.get(e.to)?.push({ id: e.from, cost: e.cost });
  }
  return { nodeMap, adj };
};

const pickLowestFNode = (
  open: ReadonlySet<string>,
  nodeMap: ReadonlyMap<string, WorldNavNode>,
  gScore: ReadonlyMap<string, number>,
  goal: WorldNavNode,
): string => {
  let cur = '';
  let bestF = Infinity;
  for (const id of open) {
    const n = nodeMap.get(id)!;
    const f =
      (gScore.get(id) ?? Infinity) +
      Math.hypot(goal.position[0] - n.position[0], goal.position[2] - n.position[2]);
    if (f < bestF) {
      bestF = f;
      cur = id;
    }
  }
  return cur;
};

const traceWorldPath = (
  goalId: string,
  came: ReadonlyMap<string, string>,
  nodeMap: ReadonlyMap<string, WorldNavNode>,
  totalCost: number,
): WorldPathResult => {
  const nodeIds: string[] = [goalId];
  let cur = goalId;
  while (came.has(cur)) {
    cur = came.get(cur)!;
    nodeIds.push(cur);
  }
  nodeIds.reverse();
  return {
    found: true,
    totalCost: round2(totalCost),
    nodeIds,
    waypoints: nodeIds.map((id) => nodeMap.get(id)!.position),
  };
};

/** Pure A* pathfinder across hierarchical `WorldNavGraph` nodes (roads, bridges, caves, trails). */
export const findWorldPath = (
  graph: WorldNavGraph,
  fromXZ: readonly [number, number],
  toXZ: readonly [number, number],
): WorldPathResult => {
  const start = nearestNavNode(graph.nodes, fromXZ);
  const goal = nearestNavNode(graph.nodes, toXZ);
  if (!start || !goal) return { found: false, totalCost: Infinity, nodeIds: [], waypoints: [] };
  const { nodeMap, adj } = buildAdjacency(graph);
  const open = new Set<string>([start.id]);
  const came = new Map<string, string>();
  const gScore = new Map<string, number>([[start.id, 0]]);
  while (open.size > 0) {
    const cur = pickLowestFNode(open, nodeMap, gScore, goal);
    if (cur === goal.id) return traceWorldPath(goal.id, came, nodeMap, gScore.get(goal.id) ?? 0);
    open.delete(cur);
    for (const nb of adj.get(cur) ?? []) {
      const tent = (gScore.get(cur) ?? Infinity) + nb.cost;
      if (tent < (gScore.get(nb.id) ?? Infinity)) {
        came.set(nb.id, cur);
        gScore.set(nb.id, tent);
        open.add(nb.id);
      }
    }
  }
  return { found: false, totalCost: Infinity, nodeIds: [], waypoints: [] };
};
