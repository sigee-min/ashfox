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
  WorldZ3VoxelBlock,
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
import { appendVillageNav } from './village/nav';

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

/** The settlement whose Gate Portal, quay, or plaza matches `pt`, if any. */
const settlementEntryOf = (
  settlements: readonly WorldCompiledSettlement[],
  pt: readonly [number, number, number],
): WorldCompiledSettlement | undefined =>
  settlements.find(
    (s) =>
      Boolean(
        s.gates?.some(
          (g) => Math.hypot(pt[0] - g.position[0], pt[2] - g.position[2]) <= Math.max(g.width, 3),
        ),
      ) ||
      Boolean(
        s.village?.quays?.some(
          (q) =>
            Math.hypot(
              pt[0] - (q.start[0] + q.end[0]) * 0.5,
              pt[2] - (q.start[1] + q.end[1]) * 0.5,
            ) <= 4,
        ),
      ) ||
      Boolean(
        s.village &&
        Math.hypot(pt[0] - s.village.plazaCenter[0], pt[2] - s.village.plazaCenter[1]) <=
          s.village.plazaRadius + 2,
      ),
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
/** Picks the closest walkable node in `entry` to connect an arriving road node cleanly. */
const findEntryAnchorNode = (
  ctx: WorldWalkContext,
  entry: WorldCompiledSettlement,
  nodes: readonly WorldNavNode[],
  pos: readonly [number, number, number],
): WorldNavNode | undefined => {
  const pfx = [
    `settlement:${entry.name}`,
    `street:${entry.name}:`,
    `lane:${entry.name}:`,
    `entrance:${entry.name}:`,
  ];
  let bestWalk: WorldNavNode | undefined;
  let bestWalkD = Infinity;
  let bestAny: WorldNavNode | undefined;
  let bestAnyD = Infinity;
  for (const n of nodes) {
    if (n.id !== pfx[0] && !pfx.slice(1).some((p) => n.id.startsWith(p))) continue;
    const d = Math.hypot(pos[0] - n.position[0], pos[2] - n.position[2]);
    if (d < bestAnyD) {
      bestAnyD = d;
      bestAny = n;
    }
    if (d < bestWalkD && isWalkableLink(ctx, n.position[0], n.position[2], pos[0], pos[2])) {
      bestWalkD = d;
      bestWalk = n;
    }
  }
  return bestWalk ?? bestAny;
};

const linkEntryAnchorEdge = (
  ctx: WorldWalkContext,
  entry: WorldCompiledSettlement,
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
  id: string,
  pos: readonly [number, number, number],
): void => {
  const anchor = findEntryAnchorNode(ctx, entry, nodes, pos);
  const targetId = anchor?.id ?? `settlement:${entry.name}`;
  const ax = anchor?.position[0] ?? entry.at[0];
  const az = anchor?.position[2] ?? entry.at[1];
  edges.push({
    from: targetId,
    to: id,
    cost: round2(Math.hypot(pos[0] - ax, pos[2] - az)),
    kind: 'road',
  });
};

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
      edges.push({
        from: prevId,
        to: id,
        cost: round2(Math.hypot(pos[0] - prevPos[0], pos[2] - prevPos[2])),
        kind: 'road',
      });
    }
    broken = false;
    if (entry) linkEntryAnchorEdge(ctx, entry, nodes, edges, id, pos);
    [prevId, prevPos, prevPt] = [id, pos, pt];
  }
};

const resolveCaveNodeId = (
  c: WorldCompiledCave,
  i: number,
  lastIdx: number,
  seg: WorldCompiledCave['segments'][number],
  nextBreak: boolean,
): string => {
  if (i === 0) return `cave:${c.name}:in`;
  const isMainEnd = Boolean(c.exit && !seg.branchId && nextBreak);
  if (i === lastIdx || isMainEnd) return `cave:${c.name}:${seg.branchId ?? 'exit'}:${i}`;
  return `cave:${c.name}:${i}`;
};

const appendCaveChambers = (
  c: WorldCompiledCave,
  segNodes: readonly { readonly id: string; readonly pos: readonly [number, number, number] }[],
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  for (const ch of c.chambers) {
    const chId = `cave:${c.name}:ch:${ch.id}`;
    const chPos: readonly [number, number, number] = [
      round2(ch.center[0]),
      round2(ch.center[1]),
      round2(ch.center[2]),
    ];
    nodes.push({ id: chId, kind: 'cave', position: chPos });
    const nearest = segNodes.reduce<{ id: string; d: number } | null>((best, sn) => {
      const d = Math.hypot(sn.pos[0] - chPos[0], sn.pos[1] - chPos[1], sn.pos[2] - chPos[2]);
      return !best || d < best.d ? { id: sn.id, d } : best;
    }, null);
    if (nearest) edges.push({ from: nearest.id, to: chId, cost: round2(nearest.d), kind: 'cave' });
  }
};

interface CaveNavNodeRef {
  readonly id: string;
  readonly pos: readonly [number, number, number];
  readonly branchId?: string;
}

const findBranchJunctionIndices = (segments: WorldCompiledCave['segments']): Set<number> => {
  const junctions = new Set<number>();
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (!seg.branchId || !seg.breakBefore) continue;
    let bestJ = -1;
    let bestD = Infinity;
    for (let j = 0; j < i; j += 1) {
      const p = segments[j]!;
      if (p.branchId) continue;
      const d = Math.hypot(
        p.center[0] - seg.center[0],
        p.center[1] - seg.center[1],
        p.center[2] - seg.center[2],
      );
      if (d < bestD) {
        bestD = d;
        bestJ = j;
      }
    }
    if (bestJ >= 0) junctions.add(bestJ);
  }
  return junctions;
};

const connectBranchJunctionEdge = (
  segNodes: readonly CaveNavNodeRef[],
  id: string,
  pos: readonly [number, number, number],
  branchId: string,
  edges: WorldNavEdge[],
): void => {
  let best: { id: string; d: number } | null = null;
  for (const sn of segNodes) {
    if (sn.branchId === branchId || (best !== null && sn.branchId !== undefined)) continue;
    const d = Math.hypot(sn.pos[0] - pos[0], sn.pos[1] - pos[1], sn.pos[2] - pos[2]);
    if (!best || (!sn.branchId && d < best.d)) best = { id: sn.id, d };
  }
  if (best) edges.push({ from: best.id, to: id, cost: round2(best.d), kind: 'cave' });
};

const appendCaveChain = (
  c: WorldCompiledCave,
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  if (c.segments.length === 0) return;
  const junctions = findBranchJunctionIndices(c.segments);
  let [prevId, prevPos]: [string | null, readonly [number, number, number] | null] = [null, null];
  const segNodes: CaveNavNodeRef[] = [];
  const lastIdx = c.segments.length - 1;
  for (let i = 0; i <= lastIdx; i += 1) {
    const seg = c.segments[i]!;
    const nextBreak = i < lastIdx && Boolean(c.segments[i + 1]!.breakBefore);
    const keep =
      i === 0 ||
      i === lastIdx ||
      Boolean(seg.breakBefore) ||
      nextBreak ||
      junctions.has(i) ||
      (prevPos !== null && isNavBend(prevPos, seg.center, c.segments[i + 1]!.center));
    if (!keep) continue;
    const id = resolveCaveNodeId(c, i, lastIdx, seg, nextBreak);
    const pos: readonly [number, number, number] = [
      round2(seg.center[0]),
      round2(seg.center[1]),
      round2(seg.center[2]),
    ];
    nodes.push({ id, kind: 'cave', position: pos });
    if (seg.breakBefore && seg.branchId)
      connectBranchJunctionEdge(segNodes, id, pos, seg.branchId, edges);
    else if (!seg.breakBefore && prevId && prevPos) {
      const cost = round2(
        Math.hypot(pos[0] - prevPos[0], pos[1] - prevPos[1], pos[2] - prevPos[2]),
      );
      edges.push({ from: prevId, to: id, cost, kind: 'cave' });
    }
    segNodes.push({ id, pos, ...(seg.branchId ? { branchId: seg.branchId } : {}) });
    [prevId, prevPos] = [id, pos];
  }
  appendCaveChambers(c, segNodes, nodes, edges);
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

const isSurfaceAccessibleNode = (
  hf: WorldHeightfield,
  caves: readonly WorldCompiledCave[],
  n: WorldNavNode,
): boolean => {
  if (n.kind !== 'cave') return true;
  for (const c of caves) {
    for (const p of c.portals) {
      if (
        Math.hypot(n.position[0] - p.position[0], n.position[2] - p.position[2]) <=
        p.radius + 2.5
      ) {
        return true;
      }
    }
  }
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
  caves: readonly WorldCompiledCave[],
  a: WorldNavNode,
  b: WorldNavNode,
  edges: WorldNavEdge[],
): void => {
  const hf = ctx.heightfield;
  if (
    isSameCave(a, b) ||
    !isSurfaceAccessibleNode(hf, caves, a) ||
    !isSurfaceAccessibleNode(hf, caves, b)
  ) {
    return;
  }
  const dist = Math.hypot(b.position[0] - a.position[0], b.position[2] - a.position[2]);
  const limit = a.kind === 'bridge' || b.kind === 'bridge' ? 72 : 48;
  if (
    dist > limit ||
    !isWalkableLink(ctx, a.position[0], a.position[2], b.position[0], b.position[2], 0.5) ||
    !isWalkableLink(ctx, a.position[0], a.position[2], b.position[0], b.position[2], 1)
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
  caves: readonly WorldCompiledCave[],
  nodes: readonly WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      tryConnectNavPair(ctx, caves, nodes[i]!, nodes[j]!, edges);
    }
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
  civilBlocks?: readonly WorldZ3VoxelBlock[],
): WorldNavGraph => {
  const ctx: WorldWalkContext = {
    heightfield: hf,
    settlements,
    bridges,
    ...(civilBlocks ? { civilBlocks } : {}),
  };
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
  appendProximityEdges(ctx, caves, nodes, edges);
  return { nodes, edges };
};
