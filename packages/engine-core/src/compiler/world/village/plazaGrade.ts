import { indexNearestPoint2d } from '../nearestPoint';
import type { WorldVillagePlan } from '../../../project/world/contract';
import type { StreetEdge, StreetGraphPlan, StreetNode, Xz } from './contract';

export const quinticFade = (edge0: number, edge1: number, x: number): number => {
  if (edge0 === edge1) return x >= edge1 ? 1 : 0;
  const u = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return u * u * u * (u * (u * 6 - 15) + 10);
};

/** The ground a settlement levels around its plaza, from planning through terracing. */
export interface PlazaGradeArea {
  /** A `hillside` village keeps its slope and levels little more than the plaza. */
  readonly plan: WorldVillagePlan;
  readonly radius: number;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly explicitElevation?: number;
  readonly blendWidth: number;
  readonly gradeWidth: number;
}

/** How strongly the plaza's level holds at a point: 1 across the core, fading to open ground. */
export const plazaGradeWeight = (area: PlazaGradeArea, [x, z]: Xz): number => {
  const dist = Math.hypot(x - area.plazaCenter[0], z - area.plazaCenter[1]);
  const pioneer =
    area.explicitElevation !== undefined || (area.radius >= 28 && area.plan !== 'hillside');
  const core = pioneer ? Math.max(4.0, area.radius * 0.78) : Math.max(3.0, area.plazaRadius * 0.65);
  const outer = pioneer
    ? area.radius + Math.max(4, area.gradeWidth)
    : core + area.blendWidth * 0.75;
  if (dist >= outer) return 0;
  return dist <= core ? 1 : quinticFade(outer, core, dist);
};

/** One point of a street's centre line at the level the street climbs to there. */
export interface StreetLevel {
  readonly at: Xz;
  readonly y: number;
  readonly halfWidth: number;
}

/** Levels along a street's own path, climbing evenly from one junction to the next. */
export const streetLevels = (
  edge: StreetEdge,
  nodes: ReadonlyMap<string, Pick<StreetNode, 'elevation'>>,
): readonly StreetLevel[] => {
  const [a, b] = [nodes.get(edge.fromId), nodes.get(edge.toId)];
  if (!a || !b) return [];
  const { points } = edge;
  const last = Math.max(1, points.length - 1);
  return points.map((at, i) => ({
    at,
    y: a.elevation + (b.elevation - a.elevation) * (i / last),
    halfWidth: edge.width * 0.5,
  }));
};

type GradeGraph = Pick<StreetGraphPlan, 'nodes' | 'edges'>;
export type StreetProbe = (at: Xz) => { readonly dist: number; readonly elev: number };

const indexStreetGrades = (graph: GradeGraph, center: Xz, elevation: number): StreetProbe => {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  // Input order breaks distance ties, with the plaza winning before any street.
  const samples = [{ pos: center, value: elevation }];
  for (const edge of graph.edges) {
    for (const { at, y } of streetLevels(edge, nodes)) samples.push({ pos: at, value: y });
  }
  const nearest = indexNearestPoint2d(samples);
  return (at) => {
    const hit = nearest(at)!;
    return { dist: hit.distance, elev: Math.round(hit.value) };
  };
};

/** Side streets only append nodes and edges during placement. Index each queried revision once. */
export const createStreetProbe = (
  graph: GradeGraph,
  center: Xz,
  elevation: number,
): StreetProbe => {
  let revision: { nodes: number; edges: number; probe: StreetProbe } | undefined;
  return (at) => {
    const nodes = graph.nodes.length;
    const edges = graph.edges.length;
    if (!revision || revision.nodes !== nodes || revision.edges !== edges) {
      revision = { nodes, edges, probe: indexStreetGrades(graph, center, elevation) };
    }
    return revision.probe(at);
  };
};
