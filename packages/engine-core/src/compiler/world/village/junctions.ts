import { WorldSpatialBins } from '../spatialBins';
import type { StreetGraphPlan, StreetNode, StreetEdge, Xz } from './contract';

export interface UrbanIntersection {
  readonly node: StreetNode;
  readonly boxHalf: number;
  readonly crossingEnd: number;
  readonly crossingRadius: number;
  readonly branches: readonly UrbanBranch[];
}

interface UrbanBranch {
  readonly edge: StreetEdge;
  readonly dir: Xz;
  readonly crossingHalfWidth: number;
}

const register = (
  byNode: Map<string, UrbanBranch[]>,
  id: string,
  edge: StreetEdge,
  sample: number,
  step: 1 | -1,
) => {
  const a = edge.points[sample];
  const b = edge.points[sample + step];
  if (!a || !b) return;
  const dx = b[0] - a[0],
    dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len <= 1e-4) return;
  const list = byNode.get(id) ?? [];
  list.push({
    edge,
    dir: [dx / len, dz / len],
    crossingHalfWidth: Math.max(1.2, edge.width * 0.5 - 0.35),
  });
  byNode.set(id, list);
};

const collectUrbanIntersections = (graph: StreetGraphPlan): readonly UrbanIntersection[] => {
  const byNode = new Map<string, UrbanBranch[]>();
  for (const edge of graph.edges) {
    register(byNode, edge.fromId, edge, 0, 1);
    register(byNode, edge.toId, edge, edge.points.length - 1, -1);
  }
  const out: UrbanIntersection[] = [];
  for (const node of graph.nodes) {
    if (node.kind === 'attachment') {
      register(byNode, node.id, node.trunk, node.sample, -1);
      register(byNode, node.id, node.trunk, node.sample, 1);
    }
    const branches = byNode.get(node.id) ?? [];
    if (branches.length < 2) continue;
    const isCorner =
      branches.length === 2 &&
      Math.abs(
        branches[0]!.dir[0] * branches[1]!.dir[0] + branches[0]!.dir[1] * branches[1]!.dir[1],
      ) < 0.85;
    if (branches.length < 3 && !isCorner && node.kind !== 'plaza') continue;
    const maxW = Math.max(...branches.map((b) => b.edge.width));
    const boxHalf = maxW * 0.5 + 0.5;
    const crossingEnd = boxHalf + 2.2;
    const crossingRadius = Math.hypot(
      crossingEnd,
      Math.max(...branches.map((b) => b.crossingHalfWidth)),
    );
    out.push({ node, boxHalf, crossingEnd, crossingRadius, branches });
  }
  return out;
};

export const JUNCTION_PAD = { secondary: 2.6, arterial: 2.9, vehicle: 4.8 } as const;
type JunctionPad = (typeof JUNCTION_PAD)[keyof typeof JUNCTION_PAD];
const MAX_PAD = Math.max(...Object.values(JUNCTION_PAD));

export interface UrbanJunctions {
  readonly ordered: readonly UrbanIntersection[];
  near(x: number, z: number, pad: JunctionPad): boolean;
}

const byGraph = new WeakMap<StreetGraphPlan, UrbanJunctions>();

/** Index the widest clearance once. Signals and crosswalks retain street graph order. */
export const urbanJunctions = (graph: StreetGraphPlan): UrbanJunctions => {
  const cached = byGraph.get(graph);
  if (cached) return cached;
  const ordered = collectUrbanIntersections(graph);
  const bins = new WorldSpatialBins<UrbanIntersection>(16);
  for (const ix of ordered) {
    const [x, z] = ix.node.pos;
    const r = ix.boxHalf + MAX_PAD;
    bins.add({ minX: x - r, maxX: x + r, minZ: z - r, maxZ: z + r }, ix);
  }
  const index: UrbanJunctions = {
    ordered,
    near(x, z, pad) {
      const candidates = bins.at(x, z);
      if (!candidates) return false;
      for (const { value: ix } of candidates) {
        if (Math.hypot(x - ix.node.pos[0], z - ix.node.pos[1]) <= ix.boxHalf + pad) return true;
      }
      return false;
    },
  };
  byGraph.set(graph, index);
  return index;
};
