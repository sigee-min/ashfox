import { indexTunnelSpines } from './tunnelRoute';
import { crossesSolid } from './roadSpline';
import { createLazyValue } from '../../lazy';
import { indexNearestPoint } from './nearestPoint';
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
import { appendProximityEdges } from './navProximity';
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

const clearRoadShortcut = (
  ctx: WorldWalkContext,
  from: WorldNavNode['position'],
  next: WorldNavNode['position'],
): boolean => {
  const { cellSize, size } = ctx.heightfield;
  const x = round2(next[0]),
    z = round2(next[2]);
  return (
    !crossesSolid(
      [from[0], from[2]],
      [x, z],
      cellSize,
      size,
      (wx, wz) => !isPointWalkable(ctx, wx, wz),
    ) && isWalkableLink(ctx, from[0], from[2], x, z, 0.5)
  );
};

const surfaceGaps = (
  ctx: WorldWalkContext,
  road: WorldCompiledRoad,
  tunnelLength: ReturnType<typeof indexTunnelSpines>,
) => {
  const { points } = road;
  const ferry = road.routeKind === 'ferry';
  const gaps = points.map(([x, , z]) => !ferry && isPointInOpenWater(ctx, x, z));
  if (ferry || !tunnelLength) return gaps;
  for (let i = 0; i < points.length; i++) {
    const length = tunnelLength(points, i);
    // Keep both portals for proximity links to the cave chain, which owns the interior.
    if (length) gaps.fill(true, i + 1, i + length - 1);
  }
  return gaps;
};

const shouldKeepRoadNode = (
  ground: WorldWalkContext | null,
  points: WorldCompiledRoad['points'],
  gaps: readonly boolean[],
  i: number,
  prevPos: readonly [number, number, number] | null,
  prevPt: readonly [number, number, number] | null,
  broken: boolean,
  hasEntry: boolean,
): boolean => {
  if (hasEntry || prevPt === null || broken || i === points.length - 1 || gaps[i + 1]) return true;
  const pt = points[i]!;
  const distFromPrev = prevPos ? Math.hypot(pt[0] - prevPos[0], pt[2] - prevPos[2]) : 0;
  const next = points[i + 1]!;
  return (
    distFromPrev >= 32 ||
    isNavBend(prevPt, pt, next) ||
    Boolean(ground && prevPos && !clearRoadShortcut(ground, prevPos, next))
  );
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
  tunnelLength: ReturnType<typeof indexTunnelSpines>,
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  const ferry = r.routeKind === 'ferry';
  const gaps = surfaceGaps(ctx, r, tunnelLength);
  let prevId: string | null = null;
  let prevPos: readonly [number, number, number] | null = null;
  let prevPt: readonly [number, number, number] | null = null;
  let broken = false;
  for (let i = 0; i < r.points.length; i += 1) {
    const pt = r.points[i]!;
    if (gaps[i]) {
      broken = prevId !== null;
      continue;
    }
    const entry = settlementEntryOf(ctx.settlements, pt);
    if (
      !shouldKeepRoadNode(
        ferry ? null : ctx,
        r.points,
        gaps,
        i,
        prevPos,
        prevPt,
        broken,
        entry !== undefined,
      )
    ) {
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
  segNodes: readonly WorldNavNode[],
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  const nearestNode = indexNearestPoint(
    segNodes.map((node) => ({ pos: node.position, value: node.id })),
  );
  for (const ch of c.chambers) {
    const chId = `cave:${c.name}:ch:${ch.id}`;
    const chPos: readonly [number, number, number] = [
      round2(ch.center[0]),
      round2(ch.center[1]),
      round2(ch.center[2]),
    ];
    nodes.push({ id: chId, kind: 'cave', position: chPos });
    const nearest = nearestNode(chPos);
    if (nearest)
      edges.push({ from: nearest.value, to: chId, cost: round2(nearest.distance), kind: 'cave' });
  }
};

// Rounding both endpoints to centimetres can change a distance by sqrt(3) cm.
// Only gaps within twice that bound need refinement against rounded retained positions.
const junctionTolerance = (2 * Math.sqrt(3)) / 100;

const caveJunctions = (segments: WorldCompiledCave['segments']) => {
  const starts = segments.flatMap((s, i) => (s.branchId && s.breakBefore ? [i] : []));
  const junctions = new Set<number>();
  const links = new Map<number, { index: number; gap: number }>();
  if (starts.length) {
    const nearest = indexNearestPoint(
      segments.slice(0, starts[0]).map((s, value) => ({ pos: s.center, value })),
    );
    for (const i of starts) {
      const hit = nearest(segments[i]!.center);
      if (!hit) continue;
      junctions.add(hit.value);
      links.set(i, { index: hit.value, gap: hit.gap });
    }
  }
  return { junctions, links };
};

const createJunctionLinker = (retained: ReadonlyMap<number, WorldNavNode>) => {
  const rounded = createLazyValue(() =>
    indexNearestPoint([...retained.values()].map((n) => ({ pos: n.position, value: n.id }))),
  );
  return ({ index, gap }: { index: number; gap: number }, node: WorldNavNode): WorldNavEdge => {
    if (gap <= junctionTolerance) {
      const hit = rounded()(node.position)!;
      return { from: hit.value, to: node.id, cost: round2(hit.distance), kind: 'cave' };
    }
    const main = retained.get(index)!;
    const [x, y, z] = main.position;
    const p = node.position;
    return {
      from: main.id,
      to: node.id,
      cost: round2(Math.hypot(x - p[0], y - p[1], z - p[2])),
      kind: 'cave',
    };
  };
};

const appendCaveChain = (
  c: WorldCompiledCave,
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  if (c.segments.length === 0) return;
  const { links, junctions } = caveJunctions(c.segments);
  const retained = new Map<number, WorldNavNode>();
  const link = createJunctionLinker(retained);
  let [prevId, prevPos]: [string | null, readonly [number, number, number] | null] = [null, null];
  const start = nodes.length;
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
    const node: WorldNavNode = { id, kind: 'cave', position: pos };
    nodes.push(node);
    const junction = links.get(i);
    if (junction) {
      edges.push(link(junction, node));
    } else if (!seg.breakBefore && prevId && prevPos) {
      const cost = round2(
        Math.hypot(pos[0] - prevPos[0], pos[1] - prevPos[1], pos[2] - prevPos[2]),
      );
      edges.push({ from: prevId, to: id, cost, kind: 'cave' });
    }
    if (!seg.branchId && links.size) retained.set(i, node);
    [prevId, prevPos] = [id, pos];
  }
  if (c.chambers.length) appendCaveChambers(c, nodes.slice(start), nodes, edges);
};

const appendRoadAndCaveGraph = (
  ctx: WorldWalkContext,
  roads: readonly WorldCompiledRoad[],
  caves: readonly WorldCompiledCave[],
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  const tunnelLength = indexTunnelSpines(caves);
  for (const r of roads) appendRoadChain(ctx, r, tunnelLength, nodes, edges);
  for (const b of ctx.bridges) {
    nodes.push({ id: `bridge:${b.name}`, kind: 'bridge', position: b.position });
  }
  for (const c of caves) appendCaveChain(c, nodes, edges);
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
