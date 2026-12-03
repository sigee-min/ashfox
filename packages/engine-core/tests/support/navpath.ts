import { round2 } from '@ashfox/internal-contracts';
import type { WorldNavGraph, WorldNavNode } from '../../src/compiler/world/contract';

interface WorldPathResult {
  readonly found: boolean;
  readonly totalCost: number;
  readonly nodeIds: readonly string[];
  readonly waypoints: readonly (readonly [number, number, number])[];
}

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
