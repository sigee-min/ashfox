import { WorldSpatialBins } from '../spatialBins';
import type { StreetGraphPlan, StreetNode, StreetEdge, Xz } from './contract';

export interface UrbanIntersection {
  readonly node: StreetNode;
  readonly boxHalf: number;
  readonly branches: readonly { readonly edge: StreetEdge; readonly dir: Xz }[];
}

const edgeOutgoingDir = (edge: StreetEdge, fromStart: boolean): Xz | null => {
  const pts = edge.points;
  if (pts.length < 2) return null;
  const a = fromStart ? pts[0]! : pts[pts.length - 1]!;
  const b = fromStart ? pts[1]! : pts[pts.length - 2]!;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return len > 1e-4 ? [(b[0] - a[0]) / len, (b[1] - a[1]) / len] : null;
};

const collectUrbanIntersections = (graph: StreetGraphPlan): readonly UrbanIntersection[] => {
  const byNode = new Map<string, { edge: StreetEdge; dir: Xz }[]>();
  for (const edge of graph.edges) {
    const startDir = edgeOutgoingDir(edge, true);
    if (startDir) {
      const list = byNode.get(edge.fromId) ?? [];
      list.push({ edge, dir: startDir });
      byNode.set(edge.fromId, list);
    }
    const endDir = edgeOutgoingDir(edge, false);
    if (endDir) {
      const list = byNode.get(edge.toId) ?? [];
      list.push({ edge, dir: endDir });
      byNode.set(edge.toId, list);
    }
  }
  const out: UrbanIntersection[] = [];
  for (const node of graph.nodes) {
    const branches = byNode.get(node.id) ?? [];
    if (branches.length < 2) continue;
    const isCorner =
      branches.length === 2 &&
      Math.abs(
        branches[0]!.dir[0] * branches[1]!.dir[0] + branches[0]!.dir[1] * branches[1]!.dir[1],
      ) < 0.85;
    if (branches.length < 3 && !isCorner && node.kind !== 'plaza') continue;
    const maxW = Math.max(...branches.map((b) => b.edge.width));
    out.push({ node, boxHalf: maxW * 0.5 + 0.5, branches });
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
