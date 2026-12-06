import type { CivilRegime } from '../contract';
import {
  gridCellIndex,
  isPointDryAndInBounds,
  sampleBaseHeight,
  type GateAnchor,
  type StreetBlock,
  type StreetEdge,
  type StreetNode,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { CIVIL_REGIME_PROFILES, surfaceIndexOf } from './regime';
import {
  clampPt,
  clipDrySegmentEnd,
  makeBlock,
  makeNode,
  makeStreetEdge,
  type ExplicitBuildingDisc,
} from './streetContext';
import { findGateDetourElbow } from './streetDetour';

interface PlanGraphCtx {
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

const makeGridNode = (
  ctx: PlanGraphCtx,
  id: string,
  fx: number,
  fz: number,
  rx: number,
  rz: number,
  u: number,
  v: number,
): StreetNode =>
  makeNode(
    ctx.env,
    id,
    clampPt(ctx.env, [ctx.center[0] + fx * u + rx * v, ctx.center[1] + fz * u + rz * v], 4),
    u === 0 && v === 0 ? 'plaza' : 'junction',
  );

const pushGridRoad = (
  ctx: PlanGraphCtx,
  id: string,
  a: StreetNode,
  b: StreetNode,
  isArterial: boolean,
  surf: number,
  sidewalkW: number,
  curbH: number,
): void => {
  ctx.edges.push(
    makeStreetEdge(
      ctx.env,
      id,
      a.id,
      b.id,
      isArterial ? 'avenue' : 'secondary',
      isArterial ? 6.0 : 4.5,
      a.pos,
      b.pos,
      surf,
      {
        allowStepped: CIVIL_REGIME_PROFILES[ctx.regime].allowStaircasesOnMainStreets,
        sidewalkWidthM: sidewalkW,
        curbHeightM: curbH,
      },
    ),
  );
};

export const isSegmentDry = (env: VillageTerrainEnv, a: Xz, b: Xz): boolean => {
  const steps = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 1.5));
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = a[0] + (b[0] - a[0]) * t;
    const z = a[1] + (b[1] - a[1]) * t;
    if (!isPointDryAndInBounds(env, x, z, 3)) return false;
    if (env.riverMask[gridCellIndex(env, x, z)]! >= 0.15) return false;
  }
  return true;
};

const addGridBlockCell = (
  ctx: PlanGraphCtx,
  gx: number,
  gz: number,
  c00: StreetNode,
  c10: StreetNode,
  c11: StreetNode,
  c01: StreetNode,
  isCenterAdjacent: boolean,
): void => {
  const blk = makeBlock(
    ctx.env,
    `blk_grid_${gx}_${gz}`,
    'urban_block',
    [c00.pos, c10.pos, c11.pos, c01.pos],
    [
      [c00.pos, c10.pos],
      [c10.pos, c11.pos],
      [c11.pos, c01.pos],
      [c01.pos, c00.pos],
    ],
    ctx.center,
    ctx.plazaRadius,
    ctx.waterEdges,
    false,
    isCenterAdjacent,
    ctx.baseElev,
  );
  if (blk) ctx.blocks.push(blk);
};

const connectGridCell = (
  ctx: PlanGraphCtx,
  grid: readonly (readonly StreetNode[])[],
  ui: number,
  vi: number,
  midIdx: number,
  aveSurf: number,
  surf: number,
  sidewalkW: number,
  curbH: number,
): void => {
  const a = grid[ui]![vi]!;
  if (!isPointDryAndInBounds(ctx.env, a.pos[0], a.pos[1], 3)) return;
  const n = grid.length;
  if (ui + 1 < n && isSegmentDry(ctx.env, a.pos, grid[ui + 1]![vi]!.pos)) {
    pushGridRoad(
      ctx,
      `g_u_${ui}_${vi}`,
      a,
      grid[ui + 1]![vi]!,
      vi === midIdx,
      vi === midIdx ? aveSurf : surf,
      sidewalkW,
      curbH,
    );
  }
  if (vi + 1 < n && isSegmentDry(ctx.env, a.pos, grid[ui]![vi + 1]!.pos)) {
    pushGridRoad(
      ctx,
      `g_v_${ui}_${vi}`,
      a,
      grid[ui]![vi + 1]!,
      ui === midIdx,
      ui === midIdx ? aveSurf : surf,
      sidewalkW,
      curbH,
    );
  }
  if (ui + 1 < n && vi + 1 < n) {
    addGridBlockCell(
      ctx,
      ui,
      vi,
      a,
      grid[ui + 1]![vi]!,
      grid[ui + 1]![vi + 1]!,
      grid[ui]![vi + 1]!,
      ui === midIdx || ui + 1 === midIdx || vi === midIdx || vi + 1 === midIdx,
    );
  }
};

/** Generates an orthogonal arterial + secondary street grid with enclosed rectangular urban blocks. */
export const addGridCityBlocks = (ctx: PlanGraphCtx, urbanR: number, axisRad: number): void => {
  const prof = CIVIL_REGIME_PROFILES[ctx.regime];
  const surf = surfaceIndexOf(prof.streetSurface);
  const aveSurf = surfaceIndexOf(prof.avenueSurface);
  const sidewalkW = ctx.regime === 'modern_urban' ? 1.5 : 0;
  const curbH = prof.curbHeightM;
  const [fx, fz] = [Math.round(Math.sin(axisRad)), Math.round(Math.cos(axisRad))];
  const [rx, rz] = [Math.round(Math.cos(axisRad)), Math.round(-Math.sin(axisRad))];
  const span = Math.max(24, Math.round(urbanR * 0.9));
  const midOff = Math.round(span * 0.42);
  const coords = span >= 46 ? [-span, -midOff, 0, midOff, span] : [-span, 0, span];
  const midIdx = Math.floor(coords.length / 2);
  const grid: StreetNode[][] = coords.map((u, ui) =>
    coords.map((v, vi) => {
      if (ui === midIdx && vi === midIdx) return ctx.nodes[0]!;
      const node = makeGridNode(ctx, `grid_${ui}_${vi}`, fx, fz, rx, rz, u, v);
      ctx.nodes.push(node);
      return node;
    }),
  );
  for (let ui = 0; ui < coords.length; ui += 1) {
    for (let vi = 0; vi < coords.length; vi += 1) {
      connectGridCell(ctx, grid, ui, vi, midIdx, aveSurf, surf, sidewalkW, curbH);
    }
  }
};

const elevateCitadelNode = (node: StreetNode, deltaY: number): StreetNode => ({
  ...node,
  elevation: node.elevation + deltaY,
});

const SQUARE_RING_DIRS: readonly (readonly [number, number])[] = [
  [0, 1],
  [1, 1],
  [1, 0],
  [1, -1],
  [0, -1],
  [-1, -1],
  [-1, 0],
  [-1, 1],
];

const pushCitadelRing = (
  ctx: PlanGraphCtx,
  tag: string,
  radius: number,
  _sectors: number,
  _axisRad: number,
  elevDelta: number,
  kind: StreetNode['kind'],
): StreetNode[] => {
  const r = Math.round(radius);
  return SQUARE_RING_DIRS.map(([dx, dz], i) => {
    const pos = clampPt(ctx.env, [ctx.center[0] + dx * r, ctx.center[1] + dz * r], 4);
    const node = elevateCitadelNode(makeNode(ctx.env, `${tag}_${i}`, pos, kind), elevDelta);
    ctx.nodes.push(node);
    return node;
  });
};

const addCitadelSectorBlocks = (
  ctx: PlanGraphCtx,
  i: number,
  j: number,
  stride: number,
  keepRing: readonly StreetNode[],
  baileyRing: readonly StreetNode[],
  outerRing: readonly StreetNode[],
): void => {
  const innerBlk = makeBlock(
    ctx.env,
    `blk_cit_in_${i}`,
    'urban_block',
    [keepRing[i]!.pos, keepRing[j]!.pos, baileyRing[j]!.pos, baileyRing[i]!.pos],
    [[baileyRing[j]!.pos, baileyRing[i]!.pos]],
    ctx.center,
    ctx.plazaRadius,
    ctx.waterEdges,
    false,
    true,
    ctx.baseElev,
  );
  if (innerBlk) ctx.blocks.push({ ...innerBlk, elevation: ctx.baseElev + 5, prominence: 8 });
  const outerBlk = makeBlock(
    ctx.env,
    `blk_cit_out_${i}`,
    'urban_block',
    [baileyRing[i]!.pos, baileyRing[j]!.pos, outerRing[j]!.pos, outerRing[i]!.pos],
    [
      [baileyRing[i]!.pos, baileyRing[j]!.pos],
      [outerRing[j]!.pos, outerRing[i]!.pos],
    ],
    ctx.center,
    ctx.plazaRadius,
    ctx.waterEdges,
    false,
    i % stride === 0,
    ctx.baseElev,
  );
  if (outerBlk) ctx.blocks.push({ ...outerBlk, elevation: ctx.baseElev + 2, prominence: 3 });
};

const addCitadelSector = (
  ctx: PlanGraphCtx,
  i: number,
  sectors: number,
  stride: number,
  stoneSurf: number,
  keepRing: readonly StreetNode[],
  baileyRing: readonly StreetNode[],
  outerRing: readonly StreetNode[],
): void => {
  const j = (i + 1) % sectors;
  const addEdge = (
    id: string,
    a: StreetNode,
    b: StreetNode,
    rank: 'ring' | 'avenue',
    w: number,
    stepped: boolean,
  ) => {
    if (rank === 'ring' && !isSegmentDry(ctx.env, a.pos, b.pos)) return;
    ctx.edges.push(
      makeStreetEdge(ctx.env, id, a.id, b.id, rank, w, a.pos, b.pos, stoneSurf, {
        allowStepped: stepped,
        startElev: a.elevation,
        endElev: b.elevation,
      }),
    );
  };
  addEdge(`cit_k_${i}`, keepRing[i]!, keepRing[j]!, 'ring', 3.6, false);
  addEdge(`cit_b_${i}`, baileyRing[i]!, baileyRing[j]!, 'ring', 4.0, false);
  addEdge(`cit_o_${i}`, outerRing[i]!, outerRing[j]!, 'ring', 4.0, false);
  if (i % stride === 0) {
    ctx.edges.push(
      makeStreetEdge(
        ctx.env,
        `cit_ramp_a_${i}`,
        'plaza',
        keepRing[i]!.id,
        'avenue',
        4.5,
        ctx.center,
        keepRing[i]!.pos,
        stoneSurf,
        { allowStepped: true, startElev: ctx.baseElev, endElev: keepRing[i]!.elevation },
      ),
    );
    addEdge(`cit_ramp_b_${i}`, keepRing[i]!, baileyRing[i]!, 'avenue', 4.5, true);
    addEdge(`cit_ramp_c_${i}`, baileyRing[i]!, outerRing[i]!, 'avenue', 4.5, true);
  }
  addCitadelSectorBlocks(ctx, i, j, stride, keepRing, baileyRing, outerRing);
};

/** Generates concentric defensive citadel wards: elevated keep/acropolis (+6m), inner bailey (+3m), outer ward. */
export const addCitadelWardBlocks = (
  ctx: PlanGraphCtx,
  urbanR: number,
  axisRad: number,
  gates: readonly GateAnchor[],
): void => {
  const stoneSurf = surfaceIndexOf('stone');
  const sectors = 8;
  const rKeep = Math.max(Math.round(ctx.plazaRadius) + 4, Math.round(urbanR * 0.3));
  const rBailey = Math.max(rKeep + 14, Math.round(urbanR * 0.62));
  const rOuter = Math.max(rBailey + 14, Math.round(urbanR * 0.92));
  const keepRing = pushCitadelRing(ctx, 'cit_keep', rKeep, sectors, axisRad, 6, 'acropolis');
  const baileyRing = pushCitadelRing(ctx, 'cit_bailey', rBailey, sectors, axisRad, 3, 'junction');
  const outerRing = pushCitadelRing(ctx, 'cit_outer', rOuter, sectors, axisRad, 0, 'junction');
  const stride = 2;
  for (let i = 0; i < sectors; i += 1) {
    addCitadelSector(ctx, i, sectors, stride, stoneSurf, keepRing, baileyRing, outerRing);
  }
  for (const g of gates) {
    ctx.edges.push(
      makeStreetEdge(
        ctx.env,
        `cit_gate_${g.id}`,
        'plaza',
        g.id,
        'avenue',
        Math.max(4.5, g.roadWidth),
        ctx.center,
        g.pos,
        stoneSurf,
        { allowStepped: true, startElev: ctx.baseElev, endElev: g.y },
      ),
    );
  }
};

const pushOutskirtGateWing = (
  ctx: PlanGraphCtx,
  gate: GateAnchor,
  idx: number,
  side: -1 | 1,
  outerPt: Xz,
  dx: number,
  dz: number,
  rx: number,
  rz: number,
): void => {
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
};

/** Appends rural farm lane ribbons and outer agricultural plots beyond settlement gates. */
export const addOutskirtsFarmlandBlocks = (
  ctx: PlanGraphCtx,
  urbanR: number,
  gates: readonly GateAnchor[],
): void => {
  const dirtSurf = surfaceIndexOf('dirt');
  gates.forEach((gate, idx) => {
    if (!gate.roadName.startsWith('main_') && gates.some((g) => g.roadName.startsWith('main_')))
      return;
    const [dx, dz] = gate.dir;
    const [rx, rz] = [-dz, dx];
    const rawOuter = clampPt(
      ctx.env,
      [ctx.center[0] + dx * (urbanR + 24), ctx.center[1] + dz * (urbanR + 24)],
      5,
    );
    const outerPt = clipDrySegmentEnd(ctx.env, gate.pos, rawOuter);
    if (!outerPt || Math.abs(sampleBaseHeight(ctx.env, outerPt[0], outerPt[1]) - gate.y) > 4)
      return;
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
        dirtSurf,
      ),
    );
    for (const side of [-1, 1] as const)
      pushOutskirtGateWing(ctx, gate, idx, side, outerPt, dx, dz, rx, rz);
  });
};

/** Connects the central plaza to each settlement gate portal along an avenue, routing around explicit buildings. */
export const addGateAvenues = (
  ctx: PlanGraphCtx,
  plan: string,
  allowMainStairs: boolean,
  aveSurf: number,
  gates: readonly GateAnchor[],
  placeBoxes: readonly ExplicitBuildingDisc[],
): void => {
  for (const gate of gates) {
    ctx.nodes.push({ id: gate.id, pos: gate.pos, elevation: gate.y, kind: 'gate' });
    if (plan === 'citadel') continue;
    const elbow = findGateDetourElbow(placeBoxes, ctx.center, gate.pos);
    const segDry = elbow
      ? isSegmentDry(ctx.env, ctx.center, elbow) && isSegmentDry(ctx.env, elbow, gate.pos)
      : isSegmentDry(ctx.env, ctx.center, gate.pos);
    if (!segDry && gate.roadName.startsWith('main_')) continue;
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
        aveSurf,
        {
          allowStepped: allowMainStairs,
          startElev: ctx.baseElev,
          endElev: gate.y,
          ...(elbow ? { elbow } : {}),
        },
      ),
    );
  }
};
