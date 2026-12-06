import type { CivilRegime, WorldCompiledParcel, WorldParcelKind } from '../contract';
import { placementsOverlap } from '../footprint';
import {
  clampAboveNeighborWater,
  distToSegment2d,
  facingToward,
  gridCellIndex,
  hash2d,
  measureSiteTerrain,
  sampleBaseHeight,
  snapCardinalDir,
  type StreetBlock,
  type StreetEdge,
  type StreetGraphPlan,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { DISTRICT_ZONING_PROFILES } from './profiles';
import { CIVIL_REGIME_PROFILES } from './regime';

interface ParcelBox {
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly footprint: readonly [number, number];
}

const toBox = (
  p: Pick<WorldCompiledParcel, 'center' | 'streetFacingDeg' | 'width' | 'depth'>,
): ParcelBox => ({
  position: [p.center[0], 0, p.center[1]],
  facingDeg: p.streetFacingDeg,
  footprint: [p.width, p.depth],
});

const hitsAnyStreet = (
  cx: number,
  cz: number,
  facingDeg: number,
  hw: number,
  hd: number,
  edges: readonly StreetEdge[],
): boolean => {
  const corners = parcelBoundary(cx, cz, facingDeg, hw * 2, hd * 2);
  for (const edge of edges) {
    const minGap = edge.width * 0.5 + 0.25;
    for (let i = 1; i < edge.points.length; i += 1) {
      const a = edge.points[i - 1]!;
      const b = edge.points[i]!;
      if (distToSegment2d([cx, cz], a, b) < minGap + Math.min(hw, hd) * 0.2) return true;
      for (const c of corners) {
        if (distToSegment2d(c, a, b) < minGap) return true;
      }
    }
  }
  return false;
};

const isParcelValid = (
  env: VillageTerrainEnv,
  cx: number,
  cz: number,
  width: number,
  depth: number,
  facingDeg: number,
  plazaCenter: Xz,
  plazaRadius: number,
  edges: readonly StreetEdge[],
  accepted: readonly WorldCompiledParcel[],
  maxRelief: number,
): boolean => {
  const box = toBox({ center: [cx, cz], streetFacingDeg: facingDeg, width, depth });
  const stats = measureSiteTerrain(env, cx, cz, facingDeg, [width, depth]);
  if (stats.outOfBounds || stats.wet || stats.relief > maxRelief) return false;
  const distPlaza = Math.hypot(cx - plazaCenter[0], cz - plazaCenter[1]);
  if (distPlaza < plazaRadius + depth * 0.5 + 1.5) return false;
  if (hitsAnyStreet(cx, cz, facingDeg, width * 0.5, depth * 0.5, edges)) return false;
  return !accepted.some((other) => placementsOverlap(box, toBox(other)));
};

const parcelBoundary = (
  cx: number,
  cz: number,
  facingDeg: number,
  width: number,
  depth: number,
): readonly Xz[] => {
  const rad = (facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  const [hw, hd] = [width * 0.5, depth * 0.5];
  const corners: readonly Xz[] = [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ];
  return corners.map(([lx, lz]) => [cx + c * lx + s * lz, cz - s * lx + c * lz] as const);
};

const inwardNormalToward = (a: Xz, b: Xz, target: Xz): Xz => {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.max(1e-6, Math.hypot(dx, dz));
  const [nx, nz] = [-dz / len, dx / len];
  const mid: Xz = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
  const dot = (target[0] - mid[0]) * nx + (target[1] - mid[1]) * nz;
  return dot >= 0 ? [nx, nz] : [-nx, -nz];
};

interface FrontageEdgeContext {
  readonly env: VillageTerrainEnv;
  readonly block: StreetBlock;
  readonly edgeIdx: number;
  readonly origin: Xz;
  readonly tangent: Xz;
  readonly inward: Xz;
  readonly actualW: number;
  readonly streetFacingDeg: number;
  readonly depthRange: readonly [number, number];
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly plazaElevation: number;
  readonly regime: CivilRegime;
  readonly streetEdges: readonly StreetEdge[];
  readonly floorHint: number;
  readonly explicitElevation: number | undefined;
}

const resolveParcelElevation = (
  ctx: FrontageEdgeContext,
  cx: number,
  cz: number,
  f0: Xz,
  f1: Xz,
  rawMeanH: number,
): number => {
  const idx = gridCellIndex(ctx.env, cx, cz);
  if (ctx.explicitElevation !== undefined) {
    return clampAboveNeighborWater(ctx.env, idx, Math.round(ctx.explicitElevation));
  }
  if (ctx.regime === 'castle_citadel') {
    const step =
      ctx.block.districtRole === 'citadel_acropolis'
        ? 8
        : ctx.block.districtRole === 'civic_plaza'
          ? 4
          : Math.max(0, Math.min(4, Math.round(ctx.block.prominence)));
    return clampAboveNeighborWater(ctx.env, idx, ctx.plazaElevation + step);
  }
  const frontElev = Math.round(
    sampleBaseHeight(ctx.env, (f0[0] + f1[0]) * 0.5, (f0[1] + f1[1]) * 0.5),
  );
  const rawElev = Math.round(Math.max(ctx.env.seaLevel + 2, rawMeanH));
  const tilted = Math.max(frontElev - 2, Math.min(frontElev + 2, rawElev));
  const distPlaza = Math.hypot(cx - ctx.plazaCenter[0], cz - ctx.plazaCenter[1]);
  const maxSlope = CIVIL_REGIME_PROFILES[ctx.regime].maxGradeSlope;
  const maxDelta = Math.max(1, Math.round(distPlaza * maxSlope));
  const bounded = Math.max(
    ctx.plazaElevation - maxDelta,
    Math.min(ctx.plazaElevation + maxDelta, tilted),
  );
  return clampAboveNeighborWater(ctx.env, idx, Math.max(ctx.env.seaLevel + 2, bounded));
};

const pushFrontageSlot = (
  ctx: FrontageEdgeContext,
  slotIdx: number,
  along: number,
  accepted: WorldCompiledParcel[],
): void => {
  const [ax, az] = ctx.origin;
  const [tx, tz] = ctx.tangent;
  const [inx, inz] = ctx.inward;
  const hVal = hash2d(ax + tx * along, az + tz * along, slotIdx + ctx.edgeIdx * 13);
  const depth = Math.max(
    4,
    Math.round(ctx.depthRange[0] + (ctx.depthRange[1] - ctx.depthRange[0]) * hVal),
  );
  const cx = Math.round(ax + tx * along + inx * (3 + depth * 0.5));
  const cz = Math.round(az + tz * along + inz * (3 + depth * 0.5));
  const maxRelief =
    ctx.block.kind === 'outer_farm' ? 10.5 : ctx.regime === 'castle_citadel' ? 28.0 : 14.5;
  if (
    !isParcelValid(
      ctx.env,
      cx,
      cz,
      ctx.actualW,
      depth,
      ctx.streetFacingDeg,
      ctx.plazaCenter,
      ctx.plazaRadius,
      ctx.streetEdges,
      accepted,
      maxRelief,
    )
  )
    return;
  const stats = measureSiteTerrain(ctx.env, cx, cz, ctx.streetFacingDeg, [ctx.actualW, depth]);
  const f0: Xz = [
    Math.round(ax + tx * (along - ctx.actualW * 0.5)),
    Math.round(az + tz * (along - ctx.actualW * 0.5)),
  ];
  const f1: Xz = [
    Math.round(ax + tx * (along + ctx.actualW * 0.5)),
    Math.round(az + tz * (along + ctx.actualW * 0.5)),
  ];
  const elev = resolveParcelElevation(ctx, cx, cz, f0, f1, stats.meanH);
  accepted.push({
    id: `${ctx.block.id}_e${ctx.edgeIdx}_p${slotIdx}`,
    blockId: ctx.block.id,
    boundary: parcelBoundary(cx, cz, ctx.streetFacingDeg, ctx.actualW, depth),
    center: [cx, cz],
    frontageEdge: [f0, f1],
    streetFacingDeg: ctx.streetFacingDeg,
    width: Math.round(ctx.actualW),
    depth,
    elevation: elev,
    districtRole: ctx.block.districtRole,
    parcelKind: DISTRICT_ZONING_PROFILES[ctx.block.districtRole].parcelKind,
    tierHint: ctx.floorHint,
  });
};

const resolveEdgeInset = (block: StreetBlock, edgeIdx: number, len: number): number => {
  if (block.id.startsWith('blk_cit_')) return len > 33 ? 6.5 : 5.5;
  if (block.kind === 'urban_block' && (edgeIdx === 1 || len > 33)) return len > 33 ? 13.2 : 8.2;
  return 2.1;
};

const resolveDepthCap = (
  block: StreetBlock,
  len: number,
  depthRange: readonly [number, number],
): number => {
  if (block.id.startsWith('blk_cit_')) return 6;
  if (block.kind === 'urban_block') return len > 33 ? 7 : 8;
  return depthRange[1];
};

const resolveFrontageSlotMetrics = (block: StreetBlock, edgeIdx: number, len: number) => {
  const prof = DISTRICT_ZONING_PROFILES[block.districtRole];
  const [minW, maxW] = prof.frontageRange;
  const usable = Math.max(0, len - resolveEdgeInset(block, edgeIdx, len) * 2);
  if (usable < minW) return null;
  const partyGap = Math.max(1, Math.round(prof.partyGap));
  const count = Math.max(1, Math.floor(usable / ((minW * 2 + maxW) / 3 + partyGap)));
  const actualW = Math.max(
    4,
    Math.floor(Math.min(maxW, Math.max(minW, usable / count - partyGap))),
  );
  const marginStart = (len - count * (actualW + partyGap) + partyGap) * 0.5;
  const depthCap = resolveDepthCap(block, len, prof.depthRange);
  const depthRange: readonly [number, number] = [
    Math.min(prof.depthRange[0], depthCap),
    Math.min(prof.depthRange[1], depthCap),
  ];
  return { count, actualW, partyGap, marginStart, depthRange };
};

const subdivideFrontageEdge = (
  env: VillageTerrainEnv,
  block: StreetBlock,
  edge: readonly [Xz, Xz],
  edgeIdx: number,
  plazaCenter: Xz,
  plazaRadius: number,
  plazaElevation: number,
  regime: CivilRegime,
  streetEdges: readonly StreetEdge[],
  floorHint: number,
  explicitElevation: number | undefined,
  accepted: WorldCompiledParcel[],
): void => {
  const [a, b] = edge;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len < 6) return;
  const metrics = resolveFrontageSlotMetrics(block, edgeIdx, len);
  if (!metrics) return;
  const rawInward = inwardNormalToward(a, b, block.center);
  const inward = snapCardinalDir(rawInward[0], rawInward[1]);
  const tangent = snapCardinalDir(b[0] - a[0], b[1] - a[1]);
  const ctx: FrontageEdgeContext = {
    env,
    block,
    edgeIdx,
    origin: a,
    tangent,
    inward,
    actualW: metrics.actualW,
    streetFacingDeg: facingToward([0, 0], [-inward[0], -inward[1]]),
    depthRange: metrics.depthRange,
    plazaCenter,
    plazaRadius,
    plazaElevation,
    regime,
    streetEdges,
    floorHint,
    explicitElevation,
  };
  for (let i = 0; i < metrics.count; i += 1) {
    pushFrontageSlot(
      ctx,
      i,
      metrics.marginStart + i * (metrics.actualW + metrics.partyGap) + metrics.actualW * 0.5,
      accepted,
    );
  }
};

const tryAppendCourtyard = (
  env: VillageTerrainEnv,
  block: StreetBlock,
  plazaCenter: Xz,
  plazaRadius: number,
  streetEdges: readonly StreetEdge[],
  accepted: WorldCompiledParcel[],
): void => {
  if (block.kind !== 'urban_block') return;
  const [cx, cz] = [Math.round(block.center[0]), Math.round(block.center[1])];
  const [w, d] = [7, 7];
  if (!isParcelValid(env, cx, cz, w, d, 0, plazaCenter, plazaRadius, streetEdges, accepted, 7)) {
    return;
  }
  const kind: WorldParcelKind = 'courtyard';
  accepted.push({
    id: `${block.id}_courtyard`,
    blockId: block.id,
    boundary: parcelBoundary(cx, cz, 0, w, d),
    center: [cx, cz],
    frontageEdge: [
      [cx - w * 0.5, cz + d * 0.5],
      [cx + w * 0.5, cz + d * 0.5],
    ],
    streetFacingDeg: 0,
    width: w,
    depth: d,
    elevation: block.elevation,
    districtRole: block.districtRole,
    parcelKind: kind,
    tierHint: 0,
  });
};

/** Subdivides zoned street blocks & ribbon strips into oriented non-overlapping parcels. */
export const solveBlockParcels = (
  env: VillageTerrainEnv,
  graph: StreetGraphPlan,
  blocks: readonly StreetBlock[],
  floorHints: ReadonlyMap<string, number>,
  plazaCenter: Xz,
  plazaRadius: number,
  plazaElevation: number,
  regime: CivilRegime,
  explicitElevation?: number,
): readonly WorldCompiledParcel[] => {
  const accepted: WorldCompiledParcel[] = [];
  for (const block of blocks) {
    const hint = floorHints.get(block.id) ?? 2;
    block.frontageEdges.forEach((edge, eIdx) =>
      subdivideFrontageEdge(
        env,
        block,
        edge,
        eIdx,
        plazaCenter,
        plazaRadius,
        plazaElevation,
        regime,
        graph.edges,
        hint,
        explicitElevation,
        accepted,
      ),
    );
    tryAppendCourtyard(env, block, plazaCenter, plazaRadius, graph.edges, accepted);
  }
  return accepted;
};
