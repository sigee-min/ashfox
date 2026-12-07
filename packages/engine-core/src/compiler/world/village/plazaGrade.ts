import type { WorldVillagePlan } from '../../../project/world/contract';
import type { StreetEdge, StreetNode, Xz } from './contract';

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
  const last = Math.max(1, edge.points.length - 1);
  return edge.points.map((at, i) => ({
    at,
    y: a.elevation + (b.elevation - a.elevation) * (i / last),
    halfWidth: edge.width * 0.5,
  }));
};
