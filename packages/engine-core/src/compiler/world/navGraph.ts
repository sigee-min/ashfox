import { round2 } from '@ashfox/internal-contracts';
import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldCompiledZone,
  WorldHeightfield,
  WorldNavEdge,
  WorldNavGraph,
  WorldNavNode,
  WorldProduct,
} from './contract';
import { sampleVoxelColumnElevation } from './noise';
import {
  isPointInOpenWater,
  isPointWalkable,
  isWalkableLink,
  navSurfaceY,
  snapToWalkable,
  type WorldWalkContext,
} from './walkability';

/** Landmarks off walkable ground get their nav node at the nearest walkable cell within this radius. */
const LANDMARK_NAV_SNAP_M = 8;

/** Encodes a bit-packed 2.5D chunk walkability mask (`chunks/c_<cx>_<cz>.nav.bin`). */
export const encodeChunkNavBin = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): { readonly navRes: number; readonly bytes: Uint8Array } => {
  const navRes = Math.min(64, Math.max(8, product.heightfield.chunkQuads));
  const step = product.heightfield.chunkSize / navRes;
  const bits = navRes * navRes;
  const ctx: WorldWalkContext = product;
  const bytes = new Uint8Array(Math.ceil(bits / 8));
  for (let z = 0; z < navRes; z += 1) {
    const wz = originZ + (z + 0.5) * step;
    for (let x = 0; x < navRes; x += 1) {
      if (isPointWalkable(ctx, originX + (x + 0.5) * step, wz)) {
        const bitIdx = z * navRes + x;
        bytes[bitIdx >> 3]! |= 1 << (bitIdx & 7);
      }
    }
  }
  return { navRes, bytes };
};

const isNavBend = (
  prev: readonly [number, number, number],
  cur: readonly [number, number, number],
  next: readonly [number, number, number],
): boolean => {
  const ax = cur[0] - prev[0];
  const ay = cur[1] - prev[1];
  const az = cur[2] - prev[2];
  const bx = next[0] - cur[0];
  const by = next[1] - cur[1];
  const bz = next[2] - cur[2];
  const la = Math.hypot(ax, ay, az);
  const lb = Math.hypot(bx, by, bz);
  if (la < 1e-4 || lb < 1e-4) return false;
  return (ax * bx + ay * by + az * bz) / (la * lb) < 0.995;
};

const groundedNavPoint = (
  ctx: WorldWalkContext,
  x: number,
  z: number,
): readonly [number, number, number] => {
  const rx = round2(x);
  const rz = round2(z);
  return [rx, round2(navSurfaceY(ctx, rx, rz)), rz];
};

/** The settlement whose pad-edge road entry or declarative plaza is `pt`, if any. */
const settlementEntryOf = (
  settlements: readonly WorldCompiledSettlement[],
  pt: readonly [number, number, number],
): WorldCompiledSettlement | undefined =>
  settlements.find((s) =>
    s.village
      ? Math.hypot(pt[0] - s.village.plazaCenter[0], pt[2] - s.village.plazaCenter[1]) <=
        s.village.plazaRadius + 2.0
      : Math.abs(Math.hypot(pt[0] - s.at[0], pt[2] - s.at[1]) - s.radius) < 1e-3,
  );

const shouldKeepRoadNode = (
  points: WorldCompiledRoad['points'],
  wet: readonly boolean[],
  i: number,
  prevPos: readonly [number, number, number] | null,
  prevPt: readonly [number, number, number] | null,
  broken: boolean,
  hasEntry: boolean,
): boolean => {
  if (hasEntry || prevPt === null || broken || i === points.length - 1 || wet[i + 1]) return true;
  const pt = points[i]!;
  const distFromPrev = prevPos ? Math.hypot(pt[0] - prevPos[0], pt[2] - prevPos[2]) : 0;
  return distFromPrev >= 32 || isNavBend(prevPt, pt, points[i + 1]!);
};

/**
 * Chains road polyline points into junction nodes. Points in open water (no deck) never become
 * nodes and break the chain, so road edges exist only where walkable geometry exists. Ferry
 * routes are boat links by design and stay continuous.
 */
const appendRoadChain = (
  ctx: WorldWalkContext,
  r: WorldCompiledRoad,
  settlements: readonly WorldCompiledSettlement[],
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  const ferry = r.routeKind === 'ferry';
  const wet = r.points.map((p) => !ferry && isPointInOpenWater(ctx, p[0], p[2]));
  let prevId: string | null = null;
  let prevPos: readonly [number, number, number] | null = null;
  let prevPt: readonly [number, number, number] | null = null;
  let broken = false;
  for (let i = 0; i < r.points.length; i += 1) {
    const pt = r.points[i]!;
    if (wet[i]) {
      broken = prevId !== null;
      continue;
    }
    const entry = settlementEntryOf(settlements, pt);
    if (!shouldKeepRoadNode(r.points, wet, i, prevPos, prevPt, broken, entry !== undefined)) {
      continue;
    }
    const id = `road:${r.name}:${i}`;
    const pos = ferry
      ? ([round2(pt[0]), round2(pt[1]), round2(pt[2])] as const)
      : groundedNavPoint(ctx, pt[0], pt[2]);
    nodes.push({ id, kind: 'junction', position: pos });
    if (prevId && prevPos && !broken) {
      const cost = round2(Math.hypot(pos[0] - prevPos[0], pos[2] - prevPos[2]));
      edges.push({ from: prevId, to: id, cost, kind: 'road' });
    }
    broken = false;
    if (entry) {
      const cost = round2(Math.hypot(pos[0] - entry.at[0], pos[2] - entry.at[1]));
      edges.push({ from: `settlement:${entry.name}`, to: id, cost, kind: 'road' });
    }
    prevId = id;
    prevPos = pos;
    prevPt = pt;
  }
};

const appendCaveChain = (
  c: WorldCompiledCave,
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  if (c.segments.length === 0) return;
  let prevId: string | null = null;
  let prevPos: readonly [number, number, number] | null = null;
  const lastIdx = c.segments.length - 1;
  for (let i = 0; i <= lastIdx; i += 1) {
    const seg = c.segments[i]!;
    const nextBreak = i < lastIdx && Boolean(c.segments[i + 1]!.breakBefore);
    const keep =
      i === 0 ||
      i === lastIdx ||
      Boolean(seg.breakBefore) ||
      nextBreak ||
      (prevPos !== null && isNavBend(prevPos, seg.center, c.segments[i + 1]!.center));
    if (!keep) continue;
    const id =
      i === 0 ? `cave:${c.name}:in` : i === lastIdx ? `cave:${c.name}:end` : `cave:${c.name}:${i}`;
    const pos: readonly [number, number, number] = [
      round2(seg.center[0]),
      round2(seg.center[1]),
      round2(seg.center[2]),
    ];
    nodes.push({ id, kind: 'cave', position: pos });
    if (!seg.breakBefore && prevId && prevPos) {
      const cost = round2(
        Math.hypot(pos[0] - prevPos[0], pos[1] - prevPos[1], pos[2] - prevPos[2]),
      );
      edges.push({ from: prevId, to: id, cost, kind: 'cave' });
    }
    prevId = id;
    prevPos = pos;
  }
};

const appendRoadAndCaveGraph = (
  ctx: WorldWalkContext,
  roads: readonly WorldCompiledRoad[],
  caves: readonly WorldCompiledCave[],
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  for (const r of roads) appendRoadChain(ctx, r, ctx.settlements, nodes, edges);
  for (const b of ctx.bridges) {
    nodes.push({ id: `bridge:${b.name}`, kind: 'bridge', position: b.position });
  }
  for (const c of caves) appendCaveChain(c, nodes, edges);
};

const isSameCave = (a: WorldNavNode, b: WorldNavNode): boolean =>
  a.kind === 'cave' && b.kind === 'cave' && a.id.split(':')[1] === b.id.split(':')[1];

const isSurfaceAccessibleNode = (hf: WorldHeightfield, n: WorldNavNode): boolean => {
  if (n.kind !== 'cave') return true;
  const surfaceY = sampleVoxelColumnElevation(
    hf.heights,
    hf.gridSize,
    hf.size,
    hf.chunkSize,
    n.position[0],
    n.position[2],
  );
  return Math.abs(n.position[1] - surfaceY) <= 2.5;
};

const tryConnectNavPair = (
  ctx: WorldWalkContext,
  a: WorldNavNode,
  b: WorldNavNode,
  edges: WorldNavEdge[],
): void => {
  const hf = ctx.heightfield;
  if (isSameCave(a, b) || !isSurfaceAccessibleNode(hf, a) || !isSurfaceAccessibleNode(hf, b)) {
    return;
  }
  const dist = Math.hypot(b.position[0] - a.position[0], b.position[2] - a.position[2]);
  const limit = a.kind === 'bridge' || b.kind === 'bridge' ? 72 : 48;
  const stepFactor = a.kind === 'bridge' || b.kind === 'bridge' ? 0.5 : 1;
  if (
    dist > limit ||
    !isWalkableLink(ctx, a.position[0], a.position[2], b.position[0], b.position[2], stepFactor)
  )
    return;
  edges.push({
    from: a.id,
    to: b.id,
    cost: round2(dist),
    kind: a.kind === 'bridge' || b.kind === 'bridge' ? 'bridge' : 'trail',
  });
};

const appendProximityEdges = (
  ctx: WorldWalkContext,
  nodes: readonly WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      tryConnectNavPair(ctx, nodes[i]!, nodes[j]!, edges);
    }
  }
};

type NavPoint = readonly [number, number, number];
type VillageLane = NonNullable<WorldCompiledSettlement['village']>['lanes'][number];

const roundNavPoint = (p: NavPoint): NavPoint => [round2(p[0]), round2(p[1]), round2(p[2])];

const collectVillageLaneWaypoints = (
  ctx: WorldWalkContext,
  lane: VillageLane | undefined,
  hubPos: NavPoint,
  entPos: NavPoint,
): readonly NavPoint[] => {
  const candidates: NavPoint[] = [];
  let last = hubPos;
  for (const pt of lane?.points ?? []) {
    const snapped = snapToWalkable(ctx, pt[0], pt[2], 2);
    if (!snapped) continue;
    const pos = roundNavPoint(snapped);
    if (Math.hypot(pos[0] - last[0], pos[2] - last[2]) < 0.5) continue;
    candidates.push(pos);
    last = pos;
  }
  const entDist = candidates.length > 0 ? Math.hypot(entPos[0] - last[0], entPos[2] - last[2]) : 1;
  if (entDist >= 0.5 || candidates.length === 0) {
    candidates.push(entPos);
  } else {
    candidates[candidates.length - 1] = entPos;
  }
  return candidates;
};

const furthestWalkableIndex = (
  ctx: WorldWalkContext,
  from: NavPoint,
  candidates: readonly NavPoint[],
  startIdx: number,
): number => {
  for (let i = candidates.length - 1; i >= startIdx; i -= 1) {
    const c = candidates[i]!;
    if (isWalkableLink(ctx, from[0], from[2], c[0], c[2])) return i;
  }
  return -1;
};

const appendVillageLaneChain = (
  ctx: WorldWalkContext,
  lanePrefix: string,
  hub: { readonly id: string; readonly position: NavPoint },
  ent: { readonly id: string; readonly position: NavPoint },
  candidates: readonly NavPoint[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): void => {
  let cur = hub;
  let startIdx = 0;
  let step = 0;
  while (startIdx < candidates.length) {
    const nextIdx = furthestWalkableIndex(ctx, cur.position, candidates, startIdx);
    if (nextIdx < 0) return;
    const isEnd = nextIdx === candidates.length - 1;
    const nextPos = candidates[nextIdx]!;
    const nextId = isEnd ? ent.id : `${lanePrefix}:${step}`;
    if (!isEnd) graph.nodes.push({ id: nextId, kind: 'junction', position: nextPos });
    graph.edges.push({
      from: cur.id,
      to: nextId,
      cost: round2(Math.hypot(nextPos[0] - cur.position[0], nextPos[2] - cur.position[2])),
      kind: 'road',
    });
    cur = { id: nextId, position: nextPos };
    startIdx = nextIdx + 1;
    step += 1;
  }
};

const appendVillageNav = (
  ctx: WorldWalkContext,
  s: WorldCompiledSettlement,
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  if (!s.village) return;
  const hubId = `settlement:${s.name}`;
  const hubPos =
    nodes.find((n) => n.id === hubId)?.position ??
    snapToWalkable(ctx, s.village.plazaCenter[0], s.village.plazaCenter[1], 4) ??
    groundedNavPoint(ctx, s.village.plazaCenter[0], s.village.plazaCenter[1]);
  const lanesByAlias = new Map(
    s.village.lanes.filter((l) => l.targetAlias).map((l) => [l.targetAlias!, l]),
  );
  const graph = { nodes, edges };
  for (const p of s.placements) {
    const door = p.doorThreshold ?? [p.position[0], p.position[2]];
    const entId = `entrance:${s.name}:${p.alias}`;
    const entPos = roundNavPoint(
      snapToWalkable(ctx, door[0], door[1], 3) ?? groundedNavPoint(ctx, door[0], door[1]),
    );
    nodes.push({ id: entId, kind: 'junction', position: entPos });
    const candidates = collectVillageLaneWaypoints(ctx, lanesByAlias.get(p.alias), hubPos, entPos);
    appendVillageLaneChain(
      ctx,
      `lane:${s.name}:${p.alias}`,
      { id: hubId, position: hubPos },
      { id: entId, position: entPos },
      candidates,
      graph,
    );
  }
};

/**
 * Builds the hierarchical navigation waypoint graph. Every surface node is grounded on the nav
 * surface (deck profile or voxel column top); landmarks snap to walkable ground within
 * 8 m, and zones without spawn points or unreachable landmarks get no node
 * (the world audit reports them through the `nav_grounding` gate).
 */
export const compileNavGraph = (
  hf: WorldHeightfield,
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
  caves: readonly WorldCompiledCave[],
  landmarks: readonly WorldCompiledLandmark[],
  zones: readonly WorldCompiledZone[],
): WorldNavGraph => {
  const ctx: WorldWalkContext = { heightfield: hf, settlements, bridges };
  const nodes: WorldNavNode[] = settlements.map((s) => {
    const cx = s.village ? s.village.plazaCenter[0] : s.at[0];
    const cz = s.village ? s.village.plazaCenter[1] : s.at[1];
    return {
      id: `settlement:${s.name}`,
      kind: 'settlement' as const,
      position: groundedNavPoint(ctx, cx, cz),
    };
  });
  for (const lm of landmarks) {
    const at = snapToWalkable(ctx, lm.position[0], lm.position[2], LANDMARK_NAV_SNAP_M);
    if (!at) continue;
    const position = [round2(at[0]), round2(at[1]), round2(at[2])] as const;
    nodes.push({ id: `landmark:${lm.name}`, kind: 'landmark', position });
  }
  for (const z of zones) {
    const spawn = z.spawnPoints[0];
    if (!spawn) continue;
    nodes.push({
      id: `zone:${z.name}`,
      kind: 'zone',
      position: groundedNavPoint(ctx, spawn[0], spawn[2]),
    });
  }
  const edges: WorldNavEdge[] = [];
  for (const s of settlements) appendVillageNav(ctx, s, nodes, edges);
  appendRoadAndCaveGraph(ctx, roads, caves, nodes, edges);
  appendProximityEdges(ctx, nodes, edges);
  return { nodes, edges };
};
