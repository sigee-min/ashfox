import type {
  WorldSettlementSpec,
  WorldSettlementTier,
  WorldSourceUnit,
} from '../../../project/world/contract';
import type { CivilRegime } from '../contract';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  sampleBaseHeight,
  type GateAnchor,
  type StreetBlock,
  type StreetEdge,
  type StreetGraphPlan,
  type StreetNode,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { SETTLEMENT_TIER_PROFILES } from './profiles';
import { CIVIL_REGIME_PROFILES, surfaceIndexOf } from './regime';
import {
  buildPerimeterAndGates,
  clampPt,
  clipDrySegmentEnd,
  detectWaterShoreEdges,
  makeBlock,
  makeNode,
  makeStreetEdge,
  resolveVistaAxisRad,
  resolveVistaTarget,
  type ExplicitBuildingDisc,
  type IncomingRoadRef,
} from './streetContext';
import {
  addCitadelWardBlocks,
  addGateAvenues,
  addGridCityBlocks,
  addOutskirtsFarmlandBlocks,
  isSegmentDry,
} from './streetPlans';

const COBBLE_SURFACE = 0;
const STONE_SURFACE = 2;
const DIRT_SURFACE = 1;

interface GraphBuildCtx {
  readonly env: VillageTerrainEnv;
  readonly center: Xz;
  readonly plazaRadius: number;
  readonly waterEdges: readonly (readonly [Xz, Xz])[];
  readonly baseElev: number;
  readonly regime: CivilRegime;
  readonly nodes: StreetNode[];
  readonly edges: StreetEdge[];
  readonly blocks: StreetBlock[];
}

const pushRingEdge = (
  ctx: GraphBuildCtx,
  id: string,
  rank: StreetEdge['rank'],
  width: number,
  a: StreetNode,
  b: StreetNode,
  surf = COBBLE_SURFACE,
): void => {
  if (!isSegmentDry(ctx.env, a.pos, b.pos)) return;
  ctx.edges.push(makeStreetEdge(ctx.env, id, a.id, b.id, rank, width, a.pos, b.pos, surf));
};

const buildSquareRingNodes = (ctx: GraphBuildCtx, coords: readonly number[]): StreetNode[][] =>
  coords.map((x, xi) =>
    coords.map((z, zi) => {
      if (x === 0 && z === 0) return ctx.nodes[0]!;
      const pos = clampPt(ctx.env, [ctx.center[0] + x, ctx.center[1] + z], 4);
      const node = makeNode(ctx.env, `ring_${xi}_${zi}`, pos, 'junction');
      ctx.nodes.push(node);
      return node;
    }),
  );

const isPlazaInteriorCell = (xi: number, zi: number, lo: number, hi: number): boolean =>
  xi >= lo && xi < hi && zi >= lo && zi < hi;

const pushSquareAxisEdge = (
  ctx: GraphBuildCtx,
  id: string,
  isAve: boolean,
  skipInner: boolean,
  a: StreetNode,
  b: StreetNode,
): void => {
  if (skipInner) return;
  pushRingEdge(
    ctx,
    id,
    isAve ? 'avenue' : 'ring',
    isAve ? 4.5 : 3.8,
    a,
    b,
    isAve ? STONE_SURFACE : COBBLE_SURFACE,
  );
};

const addSquareRingEdges = (
  ctx: GraphBuildCtx,
  grid: readonly (readonly StreetNode[])[],
  coords: readonly number[],
  mid: number,
): void => {
  const n = coords.length;
  for (let xi = 0; xi < n; xi += 1) {
    for (let zi = 0; zi < n; zi += 1) {
      const a = grid[xi]![zi]!;
      if (xi + 1 < n) {
        pushSquareAxisEdge(
          ctx,
          `ring_x_${xi}_${zi}`,
          coords[zi] === 0,
          coords[xi] === -coords[mid + 1]! && coords[zi] === 0,
          a,
          grid[xi + 1]![zi]!,
        );
      }
      if (zi + 1 < n) {
        pushSquareAxisEdge(
          ctx,
          `ring_z_${xi}_${zi}`,
          coords[xi] === 0,
          coords[zi] === -coords[mid + 1]! && coords[xi] === 0,
          a,
          grid[xi]![zi + 1]!,
        );
      }
    }
  }
};

const addUrbanSquareRingBlocks = (ctx: GraphBuildCtx, rInner: number, rOuter: number): void => {
  const ri = Math.max(Math.round(ctx.plazaRadius) + 4, Math.round(rInner));
  const ro = Math.max(ri + 12, Math.round(rOuter));
  const coords = [-ro, -ri, 0, ri, ro];
  const mid = 2;
  const grid = buildSquareRingNodes(ctx, coords);
  addSquareRingEdges(ctx, grid, coords, mid);
  for (let xi = 0; xi < coords.length - 1; xi += 1) {
    for (let zi = 0; zi < coords.length - 1; zi += 1) {
      if (isPlazaInteriorCell(xi, zi, mid - 1, mid + 1)) continue;
      const [c00, c10, c11, c01] = [
        grid[xi]![zi]!.pos,
        grid[xi + 1]![zi]!.pos,
        grid[xi + 1]![zi + 1]!.pos,
        grid[xi]![zi + 1]!.pos,
      ];
      const nearAve = xi === mid - 1 || xi === mid || zi === mid - 1 || zi === mid;
      const blk = makeBlock(
        ctx.env,
        `blk_urban_${xi}_${zi}`,
        'urban_block',
        [c00, c10, c11, c01],
        [
          [c00, c10],
          [c10, c11],
          [c11, c01],
          [c01, c00],
        ],
        ctx.center,
        ctx.plazaRadius,
        ctx.waterEdges,
        false,
        nearAve,
        ctx.baseElev,
      );
      if (blk) ctx.blocks.push(blk);
    }
  }
};

const addRibbonQuadrant = (
  ctx: GraphBuildCtx,
  fx: number,
  fz: number,
  rx: number,
  rz: number,
  side: -1 | 1,
  aAlong: number,
  bAlong: number,
  latDepth: number,
): void => {
  if (bAlong - aAlong < 10) return;
  const s0 = clampPt(
    ctx.env,
    [ctx.center[0] + fx * aAlong + rx * side * 3.5, ctx.center[1] + fz * aAlong + rz * side * 3.5],
    4,
  );
  const s1 = clampPt(
    ctx.env,
    [ctx.center[0] + fx * bAlong + rx * side * 3.5, ctx.center[1] + fz * bAlong + rz * side * 3.5],
    4,
  );
  const o0 = clampPt(ctx.env, [s0[0] + rx * side * latDepth, s0[1] + rz * side * latDepth], 4);
  const o1 = clampPt(ctx.env, [s1[0] + rx * side * latDepth, s1[1] + rz * side * latDepth], 4);
  const tag = aAlong < 0 ? 's' : 'n';
  const blk = makeBlock(
    ctx.env,
    `blk_strip_${side}_${tag}`,
    'ribbon_strip',
    [s0, s1, o1, o0],
    [[s0, s1]],
    ctx.center,
    ctx.plazaRadius,
    ctx.waterEdges,
    false,
    true,
    ctx.baseElev,
  );
  if (blk) ctx.blocks.push(blk);
};

const addLinearRibbonStrips = (
  ctx: GraphBuildCtx,
  fx: number,
  fz: number,
  rx: number,
  rz: number,
  spineHalf: number,
  latDepth: number,
  surf: number,
): void => {
  for (const side of [-1, 1] as const) {
    addRibbonQuadrant(ctx, fx, fz, rx, rz, side, -spineHalf + 2, -6, latDepth);
    addRibbonQuadrant(ctx, fx, fz, rx, rz, side, 6, spineHalf - 2, latDepth);
    const target = clampPt(
      ctx.env,
      [ctx.center[0] + rx * side * (latDepth + 4), ctx.center[1] + rz * side * (latDepth + 4)],
      4,
    );
    const cross = clipDrySegmentEnd(ctx.env, ctx.center, target);
    if (!cross) continue;
    const cId = `cross_${side > 0 ? 'e' : 'w'}`;
    ctx.nodes.push(makeNode(ctx.env, cId, cross, 'rural'));
    ctx.edges.push(
      makeStreetEdge(
        ctx.env,
        `lane_${cId}`,
        'plaza',
        cId,
        'secondary',
        2.8,
        ctx.center,
        cross,
        surf,
      ),
    );
  }
};

const addLinearRuralBlocks = (
  ctx: GraphBuildCtx,
  radius: number,
  axisRad: number,
  isLinearUrban: boolean,
): void => {
  const [fx, fz] = [Math.round(Math.sin(axisRad)), Math.round(Math.cos(axisRad))];
  const [rx, rz] = [Math.round(Math.cos(axisRad)), Math.round(-Math.sin(axisRad))];
  const spineHalf = Math.max(24, Math.round(radius * 0.92));
  const nStart = makeNode(
    ctx.env,
    'spine_a',
    clampPt(ctx.env, [ctx.center[0] - fx * spineHalf, ctx.center[1] - fz * spineHalf], 4),
    'junction',
  );
  const nEnd = makeNode(
    ctx.env,
    'spine_b',
    clampPt(ctx.env, [ctx.center[0] + fx * spineHalf, ctx.center[1] + fz * spineHalf], 4),
    'junction',
  );
  ctx.nodes.push(nStart, nEnd);
  const surf = isLinearUrban ? COBBLE_SURFACE : DIRT_SURFACE;
  ctx.edges.push(
    makeStreetEdge(
      ctx.env,
      'spine_s',
      'plaza',
      nStart.id,
      'avenue',
      4.2,
      ctx.center,
      nStart.pos,
      surf,
    ),
    makeStreetEdge(ctx.env, 'spine_n', 'plaza', nEnd.id, 'avenue', 4.2, ctx.center, nEnd.pos, surf),
  );
  addLinearRibbonStrips(ctx, fx, fz, rx, rz, spineHalf, isLinearUrban ? 16 : 24, surf);
};

const addTownOrRuralBlocks = (
  ctx: GraphBuildCtx,
  tier: WorldSettlementTier,
  plan: string,
  fortified: boolean,
  urbanR: number,
  axisRad: number,
  gates: readonly GateAnchor[],
): void => {
  const regProf = CIVIL_REGIME_PROFILES[ctx.regime];
  const useRing =
    tier === 'walled_city' || tier === 'metropolis' || tier === 'town' || plan === 'plaza_ring';
  if (useRing) {
    const rOuter = Math.round(urbanR * 0.92);
    const rInner = Math.max(
      Math.round(ctx.plazaRadius) + 4,
      Math.min(rOuter - 12, Math.round(urbanR * 0.35)),
    );
    addUrbanSquareRingBlocks(ctx, rInner, rOuter);
  } else {
    addLinearRuralBlocks(ctx, urbanR, axisRad, plan === 'hillside');
  }
  const allowFarm = regProf.hasFarmland && SETTLEMENT_TIER_PROFILES[tier].hasFarmland;
  if (allowFarm && (fortified || tier !== 'metropolis')) {
    addOutskirtsFarmlandBlocks(ctx, urbanR, gates.slice(0, 2));
  }
};

const populateGraphDistricts = (
  ctx: GraphBuildCtx,
  spec: WorldSettlementSpec,
  tier: WorldSettlementTier,
  fortified: boolean,
  urbanR: number,
  axisRad: number,
  gates: readonly GateAnchor[],
  placeBoxes: readonly ExplicitBuildingDisc[],
): void => {
  const regProf = CIVIL_REGIME_PROFILES[ctx.regime];
  const plan = spec.village?.plan ?? 'main_street';
  addGateAvenues(
    ctx,
    plan,
    regProf.allowStaircasesOnMainStreets,
    surfaceIndexOf(regProf.avenueSurface),
    gates,
    placeBoxes,
  );
  if (!spec.village || spec.village.infill === false) return;
  if (plan === 'grid') addGridCityBlocks(ctx, urbanR, axisRad);
  else if (plan === 'citadel') {
    addCitadelWardBlocks(ctx, urbanR, axisRad, gates);
  } else {
    addTownOrRuralBlocks(ctx, tier, plan, fortified, urbanR, axisRad, gates);
  }
};

/** Solves the hierarchical street network, enclosed blocks, outer ribbons, gates, and vista axis. */
export const solveStreetGraph = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  tier: WorldSettlementTier,
  regime: CivilRegime,
  fortified: boolean,
  plazaCenter: Xz,
  plazaRadius: number,
  incoming: readonly IncomingRoadRef[],
  placeBoxes: readonly ExplicitBuildingDisc[] = [],
  plazaElevation?: number,
): StreetGraphPlan => {
  const vistaTarget = resolveVistaTarget(source, spec, plazaCenter);
  const axisRad = resolveVistaAxisRad(env, plazaCenter, incoming, vistaTarget);
  const pIdx = gridCellIndex(env, plazaCenter[0], plazaCenter[1]);
  const baseElev =
    plazaElevation ??
    Math.round(
      clampAboveNeighborWater(env, pIdx, sampleBaseHeight(env, plazaCenter[0], plazaCenter[1])),
    );
  const urbanR =
    spec.village && spec.village.infill !== false
      ? Math.max(
          plazaRadius + 14,
          Math.min(spec.radius, SETTLEMENT_TIER_PROFILES[tier].defaultRadius),
        )
      : Math.max(8, spec.radius);
  const waterEdges = detectWaterShoreEdges(env, plazaCenter, urbanR);
  const { perimeter, gates } = buildPerimeterAndGates(
    plazaCenter,
    urbanR,
    axisRad,
    incoming,
    env,
    baseElev,
  );
  const ctx: GraphBuildCtx = {
    env,
    center: plazaCenter,
    plazaRadius,
    waterEdges,
    baseElev,
    regime,
    nodes: [{ id: 'plaza', pos: plazaCenter, elevation: baseElev, kind: 'plaza' }],
    edges: [],
    blocks: [],
  };
  populateGraphDistricts(ctx, spec, tier, fortified, urbanR, axisRad, gates, placeBoxes);
  return {
    nodes: ctx.nodes,
    edges: ctx.edges,
    blocks: ctx.blocks,
    perimeter,
    gates,
    vistaAxisDeg: ((axisRad * 180) / Math.PI + 360) % 360,
    ...(vistaTarget ? { vistaTarget } : {}),
    waterEdgePoints: waterEdges,
  };
};
