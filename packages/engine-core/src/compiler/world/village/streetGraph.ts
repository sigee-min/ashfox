import type {
  WorldSettlementSpec,
  WorldSettlementTier,
  WorldSourceUnit,
  WorldVillagePlan,
} from '../../../project/world/contract';
import { WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS } from '../../../project/world/limits';
import type { CivilRegime } from '../contract';
import type {
  GateAnchor,
  PlannedPlacementEntry,
  StreetGraphPlan,
  VillageTerrainEnv,
  Xz,
} from './contract';
import { SETTLEMENT_TIER_PROFILES } from './profiles';
import {
  buildPerimeterAndGates,
  detectWaterShoreEdges,
  resolveContourAxisRad,
  resolveVistaAxisRad,
  resolveVistaTarget,
  type ExplicitBuildingDisc,
  type IncomingRoadRef,
} from './streetContext';
import {
  addBranchLanes,
  addCrossroads,
  addGateAvenues,
  addMainStreet,
  addRing,
  addTerraceStreets,
  type StreetPlanCtx,
} from './streetPlans';
import { addCitadelWards, addGrid } from './streetPlanned';
import { streetBasis } from './streetTrace';

interface PlanShape {
  /** Streets laid before any building, so the authored ones can front them. */
  readonly main: (ctx: StreetPlanCtx, gates: readonly GateAnchor[]) => void;
  /** Streets threaded between the authored buildings once those stand. */
  readonly side?: (ctx: StreetPlanCtx) => void;
  /** Takes seeded side lanes; planned grids and wards are complete as drawn. */
  readonly organic: boolean;
}

/** Street shape per plan. `tier` never selects a shape; it only sets how far one fills in. */
const PLAN_SHAPES: Readonly<Record<WorldVillagePlan, PlanShape>> = {
  main_street: { main: addMainStreet, organic: true },
  crossroads: { main: addCrossroads, organic: true },
  plaza_ring: { main: addCrossroads, side: addRing, organic: true },
  hillside: { main: addMainStreet, side: addTerraceStreets, organic: true },
  grid: { main: addGrid, organic: false },
  citadel: { main: addCitadelWards, organic: false },
};

const isExpanded = (spec: WorldSettlementSpec): boolean =>
  spec.village !== undefined && spec.village.infill !== false;

const urbanRadius = (
  spec: WorldSettlementSpec,
  tier: WorldSettlementTier,
  plazaRadius: number,
): number =>
  isExpanded(spec)
    ? Math.max(plazaRadius + 8, Math.min(spec.radius, WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS[tier]))
    : Math.max(8, spec.radius);

const layMainStreets = (
  ctx: StreetPlanCtx,
  spec: WorldSettlementSpec,
  gates: readonly GateAnchor[],
): void => {
  const plan = spec.village?.plan ?? 'main_street';
  const expanded = isExpanded(spec);
  for (const gate of gates) {
    ctx.nodes.push({ id: gate.id, pos: gate.pos, elevation: gate.y, kind: 'gate' });
  }
  if (!expanded || plan !== 'citadel') {
    addGateAvenues(ctx, gates, expanded && PLAN_SHAPES[plan].organic);
  }
  if (expanded) PLAN_SHAPES[plan].main(ctx, gates);
};

const laySideStreets = (
  ctx: StreetPlanCtx,
  spec: WorldSettlementSpec,
  tier: WorldSettlementTier,
): void => {
  const shape = PLAN_SHAPES[spec.village?.plan ?? 'main_street'];
  if (!isExpanded(spec) || !shape.organic) return;
  shape.side?.(ctx);
  addBranchLanes(ctx, SETTLEMENT_TIER_PROFILES[tier].branchLanes);
};

/**
 * Lays gates, main streets and the vista axis. `addSideStreets` later threads the plan's lanes
 * between the buildings pushed to `entries`, extending the same graph.
 */
export const solveStreetGraph = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  tier: WorldSettlementTier,
  regime: CivilRegime,
  plazaCenter: Xz,
  plazaRadius: number,
  incoming: readonly IncomingRoadRef[],
  blockers: readonly ExplicitBuildingDisc[],
  plazaElevation: number,
  gradeAt: (at: Xz) => number,
  entries: readonly PlannedPlacementEntry[],
): { readonly graph: StreetGraphPlan; readonly addSideStreets: () => void } => {
  const vistaTarget = resolveVistaTarget(source, spec, plazaCenter);
  const axisRad =
    spec.village?.plan === 'hillside'
      ? resolveContourAxisRad(env, plazaCenter, spec.radius)
      : resolveVistaAxisRad(env, plazaCenter, incoming, vistaTarget);
  const urbanR = urbanRadius(spec, tier, plazaRadius);
  const waterEdgePoints = detectWaterShoreEdges(env, plazaCenter, urbanR);
  const { perimeter, gates } = buildPerimeterAndGates(
    plazaCenter,
    urbanR,
    axisRad,
    incoming,
    env,
    plazaElevation,
  );
  const ctx: StreetPlanCtx = {
    env,
    center: plazaCenter,
    plazaRadius,
    baseElev: plazaElevation,
    regime,
    gradeAt,
    reach: urbanR * 0.92,
    basis: streetBasis(axisRad),
    blockers,
    entries,
    nodes: [{ id: 'plaza', pos: plazaCenter, elevation: plazaElevation, kind: 'plaza' }],
    edges: [],
  };
  layMainStreets(ctx, spec, gates);
  const graph: StreetGraphPlan = {
    nodes: ctx.nodes,
    edges: ctx.edges,
    perimeter,
    gates,
    vistaAxisDeg: ((axisRad * 180) / Math.PI + 360) % 360,
    ...(vistaTarget ? { vistaTarget } : {}),
    waterEdgePoints,
  };
  return { graph, addSideStreets: () => laySideStreets(ctx, spec, tier) };
};
