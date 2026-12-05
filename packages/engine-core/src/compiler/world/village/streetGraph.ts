import type {
  WorldSettlementSpec,
  WorldSettlementTier,
  WorldSourceUnit,
} from '../../../project/world/contract';
import {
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
  type IncomingRoadRef,
} from './streetContext';

const COBBLE_SURFACE = 0;
const STONE_SURFACE = 2;
const DIRT_SURFACE = 1;

interface GraphBuildCtx {
  readonly env: VillageTerrainEnv;
  readonly center: Xz;
  readonly plazaRadius: number;
  readonly waterEdges: readonly (readonly [Xz, Xz])[];
  readonly baseElev: number;
  readonly nodes: StreetNode[];
  readonly edges: StreetEdge[];
  readonly blocks: StreetBlock[];
}

const addSectorRadialEdges = (
  ctx: GraphBuildCtx,
  i: number,
  stride: number,
  nIn: StreetNode,
  nOut: StreetNode,
): void => {
  if (i % stride === 0) {
    ctx.edges.push(
      makeStreetEdge(
        ctx.env,
        `ave_in_${i}`,
        'plaza',
        nIn.id,
        'avenue',
        4.5,
        ctx.center,
        nIn.pos,
        STONE_SURFACE,
      ),
      makeStreetEdge(
        ctx.env,
        `ave_ex_${i}`,
        nIn.id,
        nOut.id,
        'avenue',
        4.5,
        nIn.pos,
        nOut.pos,
        COBBLE_SURFACE,
      ),
    );
    return;
  }
  ctx.edges.push(
    makeStreetEdge(
      ctx.env,
      `lane_r_${i}`,
      nIn.id,
      nOut.id,
      'secondary',
      2.8,
      nIn.pos,
      nOut.pos,
      COBBLE_SURFACE,
    ),
  );
};

const appendSectorCorner = (
  ctx: GraphBuildCtx,
  i: number,
  stride: number,
  ang: number,
  rInner: number,
  rOuter: number,
  inner: StreetNode[],
  outer: StreetNode[],
): void => {
  const [sx, sz] = [Math.sin(ang), Math.cos(ang)];
  const nIn = makeNode(
    ctx.env,
    `ring_in_${i}`,
    clampPt(ctx.env, [ctx.center[0] + sx * rInner, ctx.center[1] + sz * rInner], 4),
    'junction',
  );
  const nOut = makeNode(
    ctx.env,
    `ring_out_${i}`,
    clampPt(ctx.env, [ctx.center[0] + sx * rOuter, ctx.center[1] + sz * rOuter], 4),
    'junction',
  );
  inner.push(nIn);
  outer.push(nOut);
  ctx.nodes.push(nIn, nOut);
  addSectorRadialEdges(ctx, i, stride, nIn, nOut);
};

const addWedgeSectorRings = (
  ctx: GraphBuildCtx,
  rInner: number,
  rOuter: number,
  sectors: number,
  axisRad: number,
): { readonly inner: readonly StreetNode[]; readonly outer: readonly StreetNode[] } => {
  const inner: StreetNode[] = [];
  const outer: StreetNode[] = [];
  const stride = Math.max(1, Math.floor(sectors / 4));
  for (let i = 0; i < sectors; i += 1) {
    appendSectorCorner(
      ctx,
      i,
      stride,
      axisRad + (i / sectors) * Math.PI * 2,
      rInner,
      rOuter,
      inner,
      outer,
    );
  }
  return { inner, outer };
};

const pushRingEdge = (
  ctx: GraphBuildCtx,
  id: string,
  width: number,
  a: StreetNode,
  b: StreetNode,
): void => {
  ctx.edges.push(
    makeStreetEdge(ctx.env, id, a.id, b.id, 'ring', width, a.pos, b.pos, COBBLE_SURFACE),
  );
};

const addUrbanWedgeBlocks = (
  ctx: GraphBuildCtx,
  rInner: number,
  rOuter: number,
  sectors: number,
  axisRad: number,
): void => {
  const { inner, outer } = addWedgeSectorRings(ctx, rInner, rOuter, sectors, axisRad);
  const singleRing = (rOuter - rInner) * Math.cos(Math.PI / sectors) < 16;
  for (let i = 0; i < sectors; i += 1) {
    const j = (i + 1) % sectors;
    const [aIn, bIn, aOut, bOut] = [inner[i]!, inner[j]!, outer[i]!, outer[j]!];
    if (!singleRing) pushRingEdge(ctx, `ring_in_${i}`, 3.8, aIn, bIn);
    pushRingEdge(ctx, `ring_out_${i}`, 3.5, aOut, bOut);
    const frontage: (readonly [Xz, Xz])[] = singleRing
      ? [[bOut.pos, aOut.pos]]
      : [
          [aIn.pos, bIn.pos],
          [bOut.pos, aOut.pos],
        ];
    const blk = makeBlock(
      ctx.env,
      `blk_urban_${i}`,
      'urban_block',
      [aIn.pos, bIn.pos, bOut.pos, aOut.pos],
      frontage,
      ctx.center,
      ctx.plazaRadius,
      ctx.waterEdges,
      false,
      i % 2 === 0,
      ctx.baseElev,
    );
    if (blk) ctx.blocks.push(blk);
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
  const [fx, fz] = [Math.sin(axisRad), Math.cos(axisRad)];
  const [rx, rz] = [Math.cos(axisRad), -Math.sin(axisRad)];
  const spineHalf = Math.max(24, radius * 0.92);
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

const addOutskirtsFarmlandBlocks = (
  ctx: GraphBuildCtx,
  urbanR: number,
  gates: readonly GateAnchor[],
): void => {
  gates.forEach((gate, idx) => {
    const [dx, dz] = gate.dir;
    const [rx, rz] = [-dz, dx];
    const rawOuter = clampPt(
      ctx.env,
      [ctx.center[0] + dx * (urbanR + 24), ctx.center[1] + dz * (urbanR + 24)],
      5,
    );
    const outerPt = clipDrySegmentEnd(ctx.env, gate.pos, rawOuter);
    if (!outerPt) return;
    const outId = `farm_end_${idx}`;
    ctx.nodes.push(makeNode(ctx.env, outId, outerPt, 'rural'));
    ctx.edges.push(
      makeStreetEdge(
        ctx.env,
        `farm_lane_${idx}`,
        gate.id,
        outId,
        'secondary',
        3.0,
        gate.pos,
        outerPt,
        DIRT_SURFACE,
      ),
    );
    for (const side of [-1, 1] as const) {
      const s0 = clampPt(
        ctx.env,
        [gate.pos[0] + dx * 4 + rx * side * 3.5, gate.pos[1] + dz * 4 + rz * side * 3.5],
        4,
      );
      const s1 = clampPt(ctx.env, [outerPt[0] + rx * side * 3.5, outerPt[1] + rz * side * 3.5], 4);
      const o0 = clampPt(ctx.env, [s0[0] + rx * side * 22, s0[1] + rz * side * 22], 4);
      const o1 = clampPt(ctx.env, [s1[0] + rx * side * 22, s1[1] + rz * side * 22], 4);
      const blk = makeBlock(
        ctx.env,
        `blk_farm_${idx}_${side > 0 ? 'r' : 'l'}`,
        'outer_farm',
        [s0, s1, o1, o0],
        [[s0, s1]],
        ctx.center,
        ctx.plazaRadius,
        ctx.waterEdges,
        true,
        false,
        ctx.baseElev,
      );
      if (blk) ctx.blocks.push(blk);
    }
  });
};

const populateGraphDistricts = (
  ctx: GraphBuildCtx,
  spec: WorldSettlementSpec,
  tier: WorldSettlementTier,
  fortified: boolean,
  urbanR: number,
  axisRad: number,
  gates: readonly GateAnchor[],
): void => {
  for (const gate of gates) {
    ctx.nodes.push(makeNode(ctx.env, gate.id, gate.pos, 'gate'));
    ctx.edges.push(
      makeStreetEdge(
        ctx.env,
        `gate_ave_${gate.id}`,
        'plaza',
        gate.id,
        'avenue',
        Math.max(4.5, gate.roadWidth),
        ctx.center,
        gate.pos,
        STONE_SURFACE,
      ),
    );
  }
  const useRing =
    tier === 'walled_city' ||
    tier === 'metropolis' ||
    tier === 'town' ||
    spec.village?.plan === 'plaza_ring';
  if (useRing) {
    const sectors = urbanR < 36 ? 4 : tier === 'metropolis' || tier === 'walled_city' ? 8 : 6;
    const rOuter = urbanR * 0.92;
    const rInner = Math.max(ctx.plazaRadius + 3.5, Math.min(rOuter - 12, urbanR * 0.35));
    addUrbanWedgeBlocks(ctx, rInner, rOuter, sectors, axisRad);
  } else {
    addLinearRuralBlocks(ctx, urbanR, axisRad, spec.village?.plan === 'hillside');
  }
  if (SETTLEMENT_TIER_PROFILES[tier].hasFarmland && (fortified || tier !== 'metropolis')) {
    addOutskirtsFarmlandBlocks(ctx, urbanR, gates.slice(0, 2));
  }
};

/** Solves the hierarchical street network, enclosed blocks, outer ribbons, gates, and vista axis. */
export const solveStreetGraph = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  tier: WorldSettlementTier,
  fortified: boolean,
  plazaCenter: Xz,
  plazaRadius: number,
  incoming: readonly IncomingRoadRef[],
): StreetGraphPlan => {
  const vistaTarget = resolveVistaTarget(source, spec, plazaCenter);
  const axisRad = resolveVistaAxisRad(env, plazaCenter, incoming, vistaTarget);
  const baseElev = Math.round(sampleBaseHeight(env, plazaCenter[0], plazaCenter[1]));
  const urbanR = Math.max(
    plazaRadius + 14,
    Math.min(spec.radius, SETTLEMENT_TIER_PROFILES[tier].defaultRadius),
  );
  const waterEdges = detectWaterShoreEdges(env, plazaCenter, urbanR);
  const { perimeter, gates } = buildPerimeterAndGates(plazaCenter, urbanR, axisRad, incoming, env);
  const ctx: GraphBuildCtx = {
    env,
    center: plazaCenter,
    plazaRadius,
    waterEdges,
    baseElev,
    nodes: [{ id: 'plaza', pos: plazaCenter, elevation: baseElev, kind: 'plaza' }],
    edges: [],
    blocks: [],
  };
  populateGraphDistricts(ctx, spec, tier, fortified, urbanR, axisRad, gates);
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
