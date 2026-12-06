import type {
  CivilRegime,
  WorldCompiledFortification,
  WorldCompiledParcel,
  WorldCompiledQuay,
  WorldCompiledRetainingWall,
  WorldCompiledStaircase,
} from '../contract';
import {
  distToSegment2d,
  facingToward,
  isPointDryAndInBounds,
  sampleBaseHeight,
  snapCardinalDir,
  type GateAnchor,
  type StreetEdge,
  type PlannedPlacementEntry,
  type StreetGraphPlan,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { CIVIL_REGIME_PROFILES } from './regime';

const clampWallPt = (env: VillageTerrainEnv, p: Xz): Xz => {
  const lim = Math.floor(env.size * 0.5 - 4);
  return [
    Math.round(Math.max(-lim, Math.min(lim, p[0]))),
    Math.round(Math.max(-lim, Math.min(lim, p[1]))),
  ];
};

const sampleWallElev = (env: VillageTerrainEnv, p: Xz): number =>
  Math.round(Math.max(env.seaLevel + 2, sampleBaseHeight(env, p[0], p[1])));

const buildParcelRetainingWalls = (
  env: VillageTerrainEnv,
  parcels: readonly WorldCompiledParcel[],
): WorldCompiledRetainingWall[] => {
  const walls: WorldCompiledRetainingWall[] = [];
  for (const parcel of parcels) {
    if (parcel.parcelKind === 'courtyard' || parcel.parcelKind === 'farmland_plot') continue;
    const pts = parcel.boundary;
    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i]!;
      const b = pts[(i + 1) % pts.length]!;
      const mx = (a[0] + b[0]) * 0.5;
      const mz = (a[1] + b[1]) * 0.5;
      const dx = mx - parcel.center[0];
      const dz = mz - parcel.center[1];
      const len = Math.max(1e-4, Math.hypot(dx, dz));
      const outX = mx + (dx / len) * 2.2;
      const outZ = mz + (dz / len) * 2.2;
      const outH = Math.round(sampleBaseHeight(env, outX, outZ));
      if (parcel.elevation - outH < 2) continue;
      walls.push({
        id: `ret_${parcel.id}_${i}`,
        start: [Math.round(a[0]), Math.round(a[1])],
        end: [Math.round(b[0]), Math.round(b[1])],
        topY: Math.round(parcel.elevation),
        bottomY: Math.round(outH - 1),
        thickness: 1,
        style: parcel.districtRole === 'harbor_quay' ? 'quay' : 'masonry',
      });
    }
  }
  return walls;
};

const emitStairSeg = (
  edge: StreetEdge,
  idx: number,
  env: VillageTerrainEnv,
  stairs: WorldCompiledStaircase[],
): void => {
  const a: Xz = [Math.round(edge.points[idx - 1]![0]), Math.round(edge.points[idx - 1]![1])];
  const b: Xz = [Math.round(edge.points[idx]![0]), Math.round(edge.points[idx]![1])];
  if (a[0] !== b[0] && a[1] !== b[1]) return;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len < 1 || len > 8) return;
  const ha = Math.round(sampleBaseHeight(env, a[0], a[1]));
  const hb = Math.round(sampleBaseHeight(env, b[0], b[1]));
  const drop = Math.abs(hb - ha);
  if (drop < 1 || drop / len < 0.25) return;
  stairs.push({
    id: `stair_${edge.id}_${idx}`,
    start: [a[0], ha, a[1]],
    end: [b[0], hb, b[1]],
    width: Math.max(2, Math.round(edge.width)),
    stepCount: Math.max(drop * 2, Math.round(len)),
  });
};

const buildStaircases = (
  env: VillageTerrainEnv,
  edges: readonly StreetEdge[],
  allowMainStairs: boolean,
): WorldCompiledStaircase[] => {
  const stairs: WorldCompiledStaircase[] = [];
  for (const edge of edges) {
    if (!edge.isStepped || edge.points.length < 2) continue;
    if (!allowMainStairs && edge.rank !== 'alley' && edge.rank !== 'stepped_alley') continue;
    for (let i = 1; i < edge.points.length; i += 1) emitStairSeg(edge, i, env, stairs);
  }
  return stairs;
};

const expandPerimeterOutsideParcels = (
  env: VillageTerrainEnv,
  center: Xz,
  perimeter: readonly Xz[],
  parcels: readonly WorldCompiledParcel[],
  entries: readonly PlannedPlacementEntry[] = [],
): readonly Xz[] => {
  let maxUrbanReach = 18;
  for (const p of parcels) {
    if (p.districtRole === 'outskirts_farmland') continue;
    const r =
      Math.hypot(p.center[0] - center[0], p.center[1] - center[1]) +
      Math.max(p.width, p.depth) * 0.55 +
      4;
    if (r > maxUrbanReach) maxUrbanReach = r;
  }
  for (const e of entries) {
    const r =
      Math.hypot(e.placement.position[0] - center[0], e.placement.position[2] - center[1]) +
      Math.hypot(e.placement.footprint[0], e.placement.footprint[1]) * 0.55 +
      4;
    if (r > maxUrbanReach) maxUrbanReach = r;
  }
  return perimeter.map((pt) => {
    const dx = pt[0] - center[0];
    const dz = pt[1] - center[1];
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    const targetR = Math.max(len, maxUrbanReach);
    const cand = clampWallPt(env, [
      center[0] + (dx / len) * targetR,
      center[1] + (dz / len) * targetR,
    ]);
    return isPointDryAndInBounds(env, cand[0], cand[1], 3) ? cand : pt;
  });
};

const splitEdgeAtGates = (
  a: Xz,
  b: Xz,
  gates: readonly GateAnchor[],
): readonly (readonly [Xz, Xz])[] => {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len < 2) return [];
  const [tx, tz] = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
  const cuts: { readonly t0: number; readonly t1: number }[] = [];
  for (const g of gates) {
    const portalHalf = Math.max(g.roadWidth * 0.5 + 1.5, 3.6);
    if (distToSegment2d(g.pos, a, b) > portalHalf + 3.0) continue;
    const proj = (g.pos[0] - a[0]) * tx + (g.pos[1] - a[1]) * tz;
    const t0 = Math.max(0, (proj - portalHalf) / len);
    const t1 = Math.min(1, (proj + portalHalf) / len);
    if (t1 > t0 + 0.01) cuts.push({ t0, t1 });
  }
  cuts.sort((u, v) => u.t0 - v.t0);
  const segs: [Xz, Xz][] = [];
  let cur = 0;
  for (const c of cuts) {
    if (c.t0 > cur + 0.02) {
      segs.push([
        [a[0] + tx * len * cur, a[1] + tz * len * cur],
        [a[0] + tx * len * c.t0, a[1] + tz * len * c.t0],
      ]);
    }
    cur = Math.max(cur, c.t1);
  }
  if (cur < 0.98) {
    segs.push([[a[0] + tx * len * cur, a[1] + tz * len * cur], b]);
  }
  return segs;
};

const buildCurtainAndTowers = (
  env: VillageTerrainEnv,
  ring: readonly Xz[],
  gates: readonly GateAnchor[],
): Pick<WorldCompiledFortification, 'wallSegments' | 'towers'> => {
  const wallSegments: WorldCompiledFortification['wallSegments'][number][] = [];
  const towers: WorldCompiledFortification['towers'][number][] = [];
  ring.forEach((pt, i) => {
    const baseY = sampleWallElev(env, pt);
    if (!gates.some((g) => Math.hypot(g.pos[0] - pt[0], g.pos[1] - pt[1]) < 6)) {
      towers.push({
        id: `tower_corner_${i}`,
        pos: pt,
        baseY,
        topY: baseY + 10.5,
        radius: 2.6,
        kind: 'corner',
      });
    }
    const next = ring[(i + 1) % ring.length]!;
    const spans = splitEdgeAtGates(pt, next, gates);
    spans.forEach(([sa, sb], si) => {
      const len = Math.hypot(sb[0] - sa[0], sb[1] - sa[1]);
      if (len < 3) return;
      const subs = Math.max(1, Math.ceil(len / 6.0));
      for (let k = 0; k < subs; k += 1) {
        const [t0, t1] = [k / subs, (k + 1) / subs];
        const p0: Xz = [sa[0] + (sb[0] - sa[0]) * t0, sa[1] + (sb[1] - sa[1]) * t0];
        const p1: Xz = [sa[0] + (sb[0] - sa[0]) * t1, sa[1] + (sb[1] - sa[1]) * t1];
        const baseSegY = Math.min(sampleWallElev(env, p0), sampleWallElev(env, p1)) - 1;
        const topSegY = Math.max(sampleWallElev(env, p0), sampleWallElev(env, p1)) + 6.5;
        wallSegments.push({
          id: `curtain_${i}_${si}_${k}`,
          start: p0,
          end: p1,
          baseY: baseSegY,
          topY: topSegY,
          thickness: 2.2,
        });
      }
      if (len >= 28) {
        const mid: Xz = [(sa[0] + sb[0]) * 0.5, (sa[1] + sb[1]) * 0.5];
        const midY = sampleWallElev(env, mid);
        towers.push({
          id: `tower_mid_${i}_${si}`,
          pos: mid,
          baseY: midY,
          topY: midY + 10.0,
          radius: 2.3,
          kind: 'interval',
        });
      }
    });
  });
  return { wallSegments, towers };
};

const intersectPerimeterRay = (center: Xz, dir: Xz, ring: readonly Xz[]): Xz | null => {
  let bestT = Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const [ex, ez] = [b[0] - a[0], b[1] - a[1]];
    const denom = dir[0] * ez - dir[1] * ex;
    if (Math.abs(denom) < 1e-6) continue;
    const [px, pz] = [a[0] - center[0], a[1] - center[1]];
    const t = (px * ez - pz * ex) / denom;
    const u = (px * dir[1] - pz * dir[0]) / denom;
    if (t > 0 && u >= -1e-4 && u <= 1 + 1e-4 && t < bestT) bestT = t;
  }
  return Number.isFinite(bestT) ? [center[0] + dir[0] * bestT, center[1] + dir[1] * bestT] : null;
};

const pushPairTowers = (
  prefix: string,
  pos: Xz,
  rx: number,
  rz: number,
  flank: number,
  offX: number,
  offZ: number,
  baseY: number,
  topY: number,
  radius: number,
  towers: WorldCompiledFortification['towers'][number][],
): void => {
  towers.push(
    {
      id: `${prefix}_l`,
      pos: [pos[0] - rx * flank + offX, pos[1] - rz * flank + offZ],
      baseY,
      topY,
      radius,
      kind: 'gate_flank',
    },
    {
      id: `${prefix}_r`,
      pos: [pos[0] + rx * flank + offX, pos[1] + rz * flank + offZ],
      baseY,
      topY,
      radius,
      kind: 'gate_flank',
    },
  );
};

const appendGatehouseEntry = (
  env: VillageTerrainEnv,
  center: Xz,
  g: StreetGraphPlan['gates'][number],
  regime: CivilRegime,
  gatehouses: WorldCompiledFortification['gatehouses'][number][],
  towers: WorldCompiledFortification['towers'][number][],
): void => {
  const baseY = sampleWallElev(env, g.pos);
  const portalWidth = Math.max(g.roadWidth + 1.5, 6.0);
  gatehouses.push({
    id: g.id,
    roadName: g.roadName,
    pos: g.pos,
    facingDeg: facingToward(center, g.pos),
    portalWidth,
    baseY,
    topY: baseY + 11.0,
  });
  const [rx, rz] = [-g.dir[1], g.dir[0]];
  const flank = portalWidth * 0.5 + 1.8;
  pushPairTowers(`${g.id}_flank`, g.pos, rx, rz, flank, 0, 0, baseY, baseY + 11.5, 2.2, towers);
  if (regime === 'castle_citadel') {
    pushPairTowers(
      `${g.id}_barb`,
      g.pos,
      rx,
      rz,
      flank,
      g.dir[0] * 4.2,
      g.dir[1] * 4.2,
      baseY,
      baseY + 10.5,
      1.9,
      towers,
    );
  }
};

const buildFortification = (
  env: VillageTerrainEnv,
  center: Xz,
  graph: StreetGraphPlan,
  parcels: readonly WorldCompiledParcel[],
  entries: readonly PlannedPlacementEntry[] = [],
  regime: CivilRegime = 'medieval_town',
): WorldCompiledFortification => {
  const ring = expandPerimeterOutsideParcels(env, center, graph.perimeter, parcels, entries);
  const gates = graph.gates.map((g) => {
    const dx = g.pos[0] - center[0];
    const dz = g.pos[1] - center[1];
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    const dir: Xz = [dx / len, dz / len];
    return { ...g, pos: clampWallPt(env, intersectPerimeterRay(center, dir, ring) ?? g.pos) };
  });
  const { wallSegments, towers: baseTowers } = buildCurtainAndTowers(env, ring, gates);
  const towers = [...baseTowers];
  const gatehouses: WorldCompiledFortification['gatehouses'][number][] = [];
  for (const g of gates) appendGatehouseEntry(env, center, g, regime, gatehouses, towers);
  return { perimeter: ring, wallSegments, towers, gatehouses };
};

const buildQuays = (
  env: VillageTerrainEnv,
  center: Xz,
  waterEdges: readonly (readonly [Xz, Xz])[],
  plazaElev: number,
): readonly WorldCompiledQuay[] =>
  waterEdges.slice(0, 6).map(([a, b], idx) => {
    const sa: Xz = [Math.round(a[0]), Math.round(a[1])];
    const sb: Xz = [Math.round(b[0]), Math.round(b[1])];
    const mid: Xz = [(sa[0] + sb[0]) * 0.5, (sa[1] + sb[1]) * 0.5];
    const [dx, dz] = [mid[0] - center[0], mid[1] - center[1]];
    const topY = Math.max(
      env.seaLevel + 2,
      Math.min(plazaElev, Math.round(sampleBaseHeight(env, mid[0], mid[1])) + 1),
    );
    return {
      id: `quay_${idx}`,
      start: sa,
      end: sb,
      topY,
      bottomY: Math.round(env.seaLevel - 2),
      ...(idx < 2 ? { pierDir: snapCardinalDir(dx, dz), pierLength: 9 } : {}),
    };
  });

/** Compiles stepped masonry retaining walls, stone staircases, defensive curtain walls/gatehouses, and harbor quays. */
export const compileSettlementInfrastructure = (
  env: VillageTerrainEnv,
  center: Xz,
  plazaElev: number,
  fortified: boolean,
  regime: CivilRegime,
  graph: StreetGraphPlan,
  parcels: readonly WorldCompiledParcel[],
  entries: readonly PlannedPlacementEntry[] = [],
): {
  readonly retainingWalls: readonly WorldCompiledRetainingWall[];
  readonly staircases: readonly WorldCompiledStaircase[];
  readonly fortification?: WorldCompiledFortification;
  readonly quays: readonly WorldCompiledQuay[];
} => {
  const retainingWalls = buildParcelRetainingWalls(env, parcels);
  const staircases = buildStaircases(
    env,
    graph.edges,
    CIVIL_REGIME_PROFILES[regime].allowStaircasesOnMainStreets,
  );
  const quays = buildQuays(env, center, graph.waterEdgePoints, plazaElev);
  const fortification = fortified
    ? buildFortification(env, center, graph, parcels, entries, regime)
    : undefined;
  return {
    retainingWalls,
    staircases,
    ...(fortification ? { fortification } : {}),
    quays,
  };
};
