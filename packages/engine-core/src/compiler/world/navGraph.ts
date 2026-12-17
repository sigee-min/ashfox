import { createLazyValue } from '../../lazy';
import type { WorldSourceUnit } from '../../project/world/contract';
import { WORLD_HEIGHT_LIMIT } from '../../project/world/limits';
import { failWorldLayout } from '../../project/world/parseSpec';
import {
  buildBridgePierCoords,
  orderRoadBridges,
  type ResolvedBridgePlan,
  snapBridgeAt,
  snapBridgeDirection,
  snapEvenBridgeSpan,
} from './bridges';
import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledPoi,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldCompiledZone,
  WorldHeightfield,
  WorldNavEdge,
  WorldNavGraph,
  WorldNavNode,
  WorldProduct,
  WorldSightlineCheck,
  WorldZ3VoxelBlock,
} from './contract';
import { isPointInPlacement, type PlacementBox } from './footprint';
import type { PlacementResolver } from './placement';
import { groundGeometry, reservePoi } from './placement';
import { crossesSolid, indexTunnelSpines } from './roads';
import { WorldReachTieredBins, WorldSpatialBins } from './footprint';
import { indexNearestPoint, sampleGridBilinear, sampleVoxelColumnElevation } from './terrain';
import { appendVillageNav } from './village/nav';
import type { FixtureCatalog } from './contract';
import {
  isPointInOpenWater,
  isPointWalkable,
  isWalkableLink,
  isWaterCell,
  navSurfaceY,
  snapToWalkable,
  worldGridIndex,
  type WorldWalkContext,
} from './walkability';
import { round2 } from '@ashfox/internal-contracts';

const NAV_PROXIMITY_LIMIT_M = 48;

const NAV_BRIDGE_PROXIMITY_LIMIT_M = 72;

const NAV_PROXIMITY_EPS_M = 1e-6;

const PORTAL_BIN_SPAN_M = 16;

type CavePortal = WorldCompiledCave['portals'][number];

interface IndexedNavNode {
  readonly index: number;
  readonly node: WorldNavNode;
}

const isSameCave = (a: WorldNavNode, b: WorldNavNode): boolean =>
  a.kind === 'cave' && b.kind === 'cave' && a.id.split(':')[1] === b.id.split(':')[1];

const buildPortalBins = (
  caves: readonly WorldCompiledCave[],
): WorldReachTieredBins<CavePortal> | undefined => {
  let bins: WorldReachTieredBins<CavePortal> | undefined;
  for (const c of caves) {
    for (const p of c.portals) {
      bins ??= new WorldReachTieredBins<CavePortal>(PORTAL_BIN_SPAN_M);
      bins.add(p.position[0], p.position[2], p.radius + 2.5, p);
    }
  }
  return bins;
};

const createAccessibilityChecker = (
  hf: WorldHeightfield,
  caves: readonly WorldCompiledCave[],
  nodeCount: number,
): ((entry: IndexedNavNode) => boolean) => {
  const cache = new Int8Array(nodeCount);
  let portalBins: WorldReachTieredBins<CavePortal> | undefined;
  let portalBinsBuilt = false;

  return (entry: IndexedNavNode): boolean => {
    const n = entry.node;
    if (n.kind !== 'cave') return true;
    const cached = cache[entry.index]!;
    if (cached !== 0) return cached === 1;

    if (!portalBinsBuilt) {
      portalBins = buildPortalBins(caves);
      portalBinsBuilt = true;
    }
    const nearPortal = portalBins?.someNear(
      n.position[0],
      n.position[2],
      NAV_PROXIMITY_EPS_M,
      (p) =>
        Math.hypot(n.position[0] - p.position[0], n.position[2] - p.position[2]) <= p.radius + 2.5,
    );
    if (nearPortal) {
      cache[entry.index] = 1;
      return true;
    }
    const surfaceY = sampleVoxelColumnElevation(
      hf.heights,
      hf.gridSize,
      hf.size,
      hf.chunkSize,
      n.position[0],
      n.position[2],
    );
    const accessible = Math.abs(n.position[1] - surfaceY) <= 2.5;
    cache[entry.index] = accessible ? 1 : -1;
    return accessible;
  };
};

const tryConnectNavPair = (
  ctx: WorldWalkContext,
  a: IndexedNavNode,
  b: IndexedNavNode,
  isAccessible: (entry: IndexedNavNode) => boolean,
  edges: WorldNavEdge[],
): void => {
  if (isSameCave(a.node, b.node)) return;
  const dist = Math.hypot(
    b.node.position[0] - a.node.position[0],
    b.node.position[2] - a.node.position[2],
  );
  const limit =
    a.node.kind === 'bridge' || b.node.kind === 'bridge'
      ? NAV_BRIDGE_PROXIMITY_LIMIT_M
      : NAV_PROXIMITY_LIMIT_M;
  if (
    dist > limit ||
    !isAccessible(a) ||
    !isAccessible(b) ||
    !isWalkableLink(
      ctx,
      a.node.position[0],
      a.node.position[2],
      b.node.position[0],
      b.node.position[2],
      0.5,
    ) ||
    !isWalkableLink(
      ctx,
      a.node.position[0],
      a.node.position[2],
      b.node.position[0],
      b.node.position[2],
      1,
    )
  ) {
    return;
  }
  edges.push({
    from: a.node.id,
    to: b.node.id,
    cost: round2(dist),
    kind: a.node.kind === 'bridge' || b.node.kind === 'bridge' ? 'bridge' : 'trail',
  });
};

/** Appends deterministic trail and bridge proximity edges using XZ spatial bins. */
const appendProximityEdges = (
  ctx: WorldWalkContext,
  caves: readonly WorldCompiledCave[],
  nodes: readonly WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  if (nodes.length < 2) return;
  let hasBridge = false;
  const indexed: IndexedNavNode[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (node.kind === 'bridge') hasBridge = true;
    indexed.push({ index: i, node });
  }

  const queryRadius = hasBridge ? NAV_BRIDGE_PROXIMITY_LIMIT_M : NAV_PROXIMITY_LIMIT_M;
  const pad = queryRadius + NAV_PROXIMITY_EPS_M;
  const bins = new WorldSpatialBins<IndexedNavNode>(queryRadius);
  for (const entry of indexed) {
    bins.addPoint(entry.node.position[0], entry.node.position[2], entry);
  }

  const isAccessible = createAccessibilityChecker(ctx.heightfield, caves, nodes.length);
  for (const a of indexed) {
    const candidates = bins.queryRadius(a.node.position[0], a.node.position[2], pad);
    for (const b of candidates) {
      if (b.index > a.index) tryConnectNavPair(ctx, a, b, isAccessible, edges);
    }
  }
};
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

/** Picks the closest walkable node in `entry` to connect an arriving road node cleanly. */
const findEntryAnchorNode = (
  ctx: WorldWalkContext,
  entry: WorldCompiledSettlement,
  nodes: readonly WorldNavNode[],
  pos: readonly [number, number, number],
): WorldNavNode | undefined => {
  const hub = `settlement:${entry.name}`;
  const prefixes = [`street:${entry.name}:`, `lane:${entry.name}:`, `entrance:${entry.name}:`];
  let bestWalk: WorldNavNode | undefined;
  let bestWalkD = Infinity;
  for (const n of nodes) {
    if (n.id !== hub && !prefixes.some((p) => n.id.startsWith(p))) continue;
    const d = Math.hypot(pos[0] - n.position[0], pos[2] - n.position[2]);
    if (d < bestWalkD && isWalkableLink(ctx, n.position[0], n.position[2], pos[0], pos[2])) {
      bestWalkD = d;
      bestWalk = n;
    }
  }
  return bestWalk;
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
  if (!anchor) return;
  const [ax, , az] = anchor.position;
  edges.push({
    from: anchor.id,
    to: id,
    cost: round2(Math.hypot(pos[0] - ax, pos[2] - az)),
    kind: 'road',
  });
};

/**
 * Chains road polyline points into junction nodes. Points in open water (no deck) never become
 * nodes and break the chain, so road edges exist only where walkable geometry exists. Ferry
 * routes are boat links by design and stay continuous.
 */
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
const spawnMargin = 0.5;

const indexObstacles = (settlements: readonly WorldCompiledSettlement[]) => {
  const safe = new WorldReachTieredBins<{ order: number; settlement: WorldCompiledSettlement }>(16);
  const placements = new WorldReachTieredBins<PlacementBox>(16);
  settlements.forEach((settlement, order) => {
    safe.add(settlement.at[0], settlement.at[1], settlement.safeZone, { order, settlement });
    for (const p of settlement.placements) {
      const reach = Math.hypot(p.footprint[0] / 2 + spawnMargin, p.footprint[1] / 2 + spawnMargin);
      placements.add(p.position[0], p.position[2], reach, p);
    }
  });
  return { safe, placements };
};

type Obstacles = ReturnType<typeof indexObstacles>;

const isSafeSpawnCoord = (
  wx: number,
  wz: number,
  danger: number,
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  obstacles: Obstacles,
  gridSize: number,
  size: number,
  seaLevel: number,
): boolean => {
  const half = size * 0.5;
  if (Math.abs(wx) > half || Math.abs(wz) > half) return false;
  const gx = Math.max(0, Math.min(gridSize - 1, Math.round(((wx + half) / size) * (gridSize - 1))));
  const gz = Math.max(0, Math.min(gridSize - 1, Math.round(((wz + half) / size) * (gridSize - 1))));
  const idx = gz * gridSize + gx;
  if (isWaterCell(heights, waterLevel, seaLevel, idx)) return false;
  if (normals[idx * 3 + 1]! < 0.72) return false;
  if (
    danger > 0 &&
    obstacles.safe.someNear(
      wx,
      wz,
      0,
      ({ settlement: s }) => Math.hypot(wx - s.at[0], wz - s.at[1]) <= s.safeZone,
    )
  )
    return false;
  return !obstacles.placements.someNear(wx, wz, 0, (p) =>
    isPointInPlacement(p, wx, wz, spawnMargin),
  );
};

const findSafeZoneConflict = (
  { minX, minZ, maxX, maxZ }: WorldSourceUnit['zones'][number]['bounds'],
  danger: number,
  obstacles: Obstacles,
): string | undefined => {
  if (danger <= 0) return undefined;
  const candidates = obstacles.safe.spansFrom(0).flatMap((span) =>
    obstacles.safe.queryTier(span, {
      minX: minX - span,
      maxX: maxX + span,
      minZ: minZ - span,
      maxZ: maxZ + span,
    }),
  );
  for (const { settlement: s } of candidates.sort((a, b) => a.order - b.order)) {
    const cx = Math.max(minX, Math.min(maxX, s.at[0]));
    const cz = Math.max(minZ, Math.min(maxZ, s.at[1]));
    if (Math.hypot(cx - s.at[0], cz - s.at[1]) <= s.safeZone) return s.name;
  }
  return undefined;
};

const collectZoneSpawnPoints = (
  zoneBounds: WorldSourceUnit['zones'][number]['bounds'],
  danger: number,
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  obstacles: Obstacles,
  gridSize: number,
  terrain: WorldSourceUnit['terrain'],
): readonly (readonly [number, number, number])[] => {
  const { size, chunkSize, seaLevel } = terrain;
  const pts: (readonly [number, number, number])[] = [];
  const stepX = Math.max(4, (zoneBounds.maxX - zoneBounds.minX) / 5);
  const stepZ = Math.max(4, (zoneBounds.maxZ - zoneBounds.minZ) / 5);
  for (let z = zoneBounds.minZ + stepZ * 0.5; z < zoneBounds.maxZ; z += stepZ) {
    for (let x = zoneBounds.minX + stepX * 0.5; x < zoneBounds.maxX; x += stepX) {
      if (
        isSafeSpawnCoord(
          x,
          z,
          danger,
          heights,
          normals,
          waterLevel,
          obstacles,
          gridSize,
          size,
          seaLevel,
        )
      ) {
        const y = sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z);
        pts.push([round2(x), round2(y), round2(z)]);
      }
    }
  }
  return pts;
};

const groundZonePatrols = (
  routes: WorldSourceUnit['zones'][number]['patrolRoutes'],
  danger: number,
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  obstacles: Obstacles,
  gridSize: number,
  terrain: WorldSourceUnit['terrain'],
) => {
  const { size, chunkSize, seaLevel } = terrain;
  let unwalkable = 0;
  const grounded = routes.map((route) =>
    route.map(([px, pz]) => {
      if (
        !isSafeSpawnCoord(
          px,
          pz,
          danger,
          heights,
          normals,
          waterLevel,
          obstacles,
          gridSize,
          size,
          seaLevel,
        )
      ) {
        unwalkable += 1;
      }
      const y = sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, px, pz);
      return [round2(px), round2(y), round2(pz)] as const;
    }),
  );
  return { patrolRoutes: grounded, unwalkablePatrolPoints: unwalkable };
};

const compileSingleZone = (
  z: WorldSourceUnit['zones'][number],
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  obstacles: Obstacles,
  gridSize: number,
  terrain: WorldSourceUnit['terrain'],
): WorldCompiledZone => {
  const patrols = groundZonePatrols(
    z.patrolRoutes,
    z.danger,
    heights,
    normals,
    waterLevel,
    obstacles,
    gridSize,
    terrain,
  );
  const safeZoneConflict = findSafeZoneConflict(z.bounds, z.danger, obstacles);
  const spawnPoints = collectZoneSpawnPoints(
    z.bounds,
    z.danger,
    heights,
    normals,
    waterLevel,
    obstacles,
    gridSize,
    terrain,
  );
  return {
    name: z.name,
    kind: z.kind,
    bounds: z.bounds,
    danger: z.danger,
    ...(safeZoneConflict ? { safeZoneConflict } : {}),
    patrolRoutes: patrols.patrolRoutes,
    unwalkablePatrolPoints: patrols.unwalkablePatrolPoints,
    spawnPoints,
    ...(z.encounter ? { encounter: z.encounter } : {}),
  };
};

const softenNeighborhoodAt = (
  px: number,
  pz: number,
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  lockedPads: Uint8Array,
  roadMask: Float32Array,
  gridSize: number,
  half: number,
  cellSize: number,
): void => {
  const cx = Math.max(1, Math.min(gridSize - 2, Math.round((px + half) / cellSize)));
  const cz = Math.max(1, Math.min(gridSize - 2, Math.round((pz + half) / cellSize)));
  const center = heights[cz * gridSize + cx]!;
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const idx = (cz + dz) * gridSize + (cx + dx);
      if (lockedPads[idx] || roadMask[idx]! >= 0.25) continue;
      if (isWaterCell(heights, waterLevel, seaLevel, idx)) continue;
      const snap = Math.round(center);
      heights[idx] = Math.max(snap - 0.4, Math.min(snap + 0.4, heights[idx]!));
    }
  }
};

/** Softens explicit patrol waypoint neighborhoods slightly so integer quantization keeps slopes walkable. */
export const softenZonePatrolTerrains = (
  zones: WorldSourceUnit['zones'],
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  lockedPads: Uint8Array,
  roadMask: Float32Array,
  gridSize: number,
  size: number,
): void => {
  const half = size * 0.5;
  const cellSize = size / (gridSize - 1);
  for (const z of zones) {
    for (const route of z.patrolRoutes) {
      for (const [px, pz] of route) {
        softenNeighborhoodAt(
          px,
          pz,
          heights,
          waterLevel,
          seaLevel,
          lockedPads,
          roadMask,
          gridSize,
          half,
          cellSize,
        );
      }
    }
  }
};

/** Compiles gameplay zones with grounded patrol routes, safe-zone overlap checks, and spawn points. */
export const compileWorldZones = (
  source: WorldSourceUnit,
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
): readonly WorldCompiledZone[] => {
  if (!source.zones.length) return [];
  const obstacles = indexObstacles(settlements);
  return source.zones.map((z) =>
    compileSingleZone(z, heights, normals, waterLevel, obstacles, gridSize, source.terrain),
  );
};
const raycastLandmarkLos = (
  heights: Float32Array,
  gridSize: number,
  size: number,
  { pos: fromRaw, hasY }: WorldSourceUnit['landmarks'][number]['visibilityFrom'][number],
  target: readonly [number, number, number],
  groundY: number,
  elevation: number,
): WorldSightlineCheck => {
  const fromY = hasY
    ? fromRaw[1]
    : round2(sampleGridBilinear(heights, gridSize, size, fromRaw[0], fromRaw[2]) + 1.7);
  const from: readonly [number, number, number] = [fromRaw[0], fromY, fromRaw[2]];
  const dist = Math.hypot(target[0] - from[0], target[2] - from[2]);
  const cellStep = Math.max(1, (size / Math.max(2, gridSize - 1)) * 0.5);
  const steps = Math.max(2, Math.floor(dist / cellStep));
  const trace = (peakY: number) => {
    let blocker: readonly [number, number, number] | undefined;
    let maxBlock = 0;
    for (let i = 1; i < steps; i += 1) {
      const t = i / steps;
      const x = from[0] + (target[0] - from[0]) * t;
      const z = from[2] + (target[2] - from[2]) * t;
      const rayY = from[1] + (peakY - from[1]) * t;
      const h = sampleGridBilinear(heights, gridSize, size, x, z);
      const excess = h - (rayY - 0.15);
      if (excess > 0) {
        if (!blocker) blocker = [round2(x), round2(h), round2(z)];
        const requiredAtPeak = excess / t;
        maxBlock = Math.max(maxBlock, requiredAtPeak);
      }
    }
    return { blocker, maxBlock };
  };
  const { blocker, maxBlock } = trace(target[1]);
  if (!blocker) return { from, visible: true };
  // Only interior samples are tested (0 < t < 1). Verify the rounded authored
  // peak, including a repair that just fits below the source height ceiling.
  const delta = Math.min(round2(maxBlock + 1), WORLD_HEIGHT_LIMIT - elevation);
  const repaired = round2(groundY + (elevation + delta));
  const clears = delta > 0 && Number.isFinite(repaired) && !trace(repaired).blocker;
  return { from, visible: false, blocker, requiredElevationDelta: clears ? delta : null };
};

/** Compiles declared landmarks and verifies 3D terrain line-of-sight from `visibility_from` points. */
export const compileLandmarks = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
): readonly WorldCompiledLandmark[] =>
  source.landmarks.map((lm) => {
    const groundY = lm.hasExplicitY
      ? lm.at[1]
      : sampleGridBilinear(heights, gridSize, size, lm.at[0], lm.at[2]);
    const peakY = round2(groundY + lm.elevation);
    const target: readonly [number, number, number] = [lm.at[0], peakY, lm.at[2]];
    return {
      name: lm.name,
      kind: lm.kind,
      position: [lm.at[0], round2(groundY), lm.at[2]],
      peakY,
      sightlines: lm.visibilityFrom.map((v) =>
        raycastLandmarkLos(heights, gridSize, size, v, target, groundY, lm.elevation),
      ),
    };
  });
const balanceBankEnds = (
  bankA: number,
  bankB: number,
  maxDrop: number,
  minA: number,
  minB: number,
): readonly [number, number] => {
  if (Math.abs(bankA - bankB) <= maxDrop) {
    return [Math.max(bankA, minA), Math.max(bankB, minB)];
  }
  const mid = (bankA + bankB) * 0.5;
  let nextA = Math.round(Math.max(minA, mid - maxDrop * 0.5, Math.min(mid + maxDrop * 0.5, bankA)));
  let nextB = Math.round(Math.max(minB, mid - maxDrop * 0.5, Math.min(mid + maxDrop * 0.5, bankB)));
  if (nextA - nextB > maxDrop) nextB = Math.max(minB, nextA - maxDrop);
  if (nextB - nextA > maxDrop) nextA = Math.max(minA, nextB - maxDrop);
  return [nextA, nextB];
};

const sampleSpanWaterFloor = (
  plan: ResolvedBridgePlan,
  heights: Float32Array,
  waterLevel: Float32Array | undefined,
  riverMask: Float32Array | undefined,
  gridSize: number,
  size: number,
): number => {
  if (!waterLevel) return -1e6;
  const cellSize = size / (gridSize - 1);
  let maxWater = -1e6;
  for (let k = 1; k <= 9; k += 1) {
    const along = (k / 10 - 0.5) * plan.span;
    const wx = plan.at[0] + plan.direction[0] * along;
    const wz = plan.at[1] + plan.direction[1] * along;
    const idx = worldGridIndex({ gridSize, size, cellSize }, wx, wz);
    const wet = waterLevel[idx]! > heights[idx]! + 0.05 || (riverMask?.[idx] ?? 0) >= 0.15;
    if (wet && waterLevel[idx]! > -1e5) maxWater = Math.max(maxWater, waterLevel[idx]!);
  }
  return maxWater > -1e5 ? maxWater + plan.profile.clearance : -1e6;
};

const resolveBridgeBankEnds = (
  plan: ResolvedBridgePlan,
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
  maxSlope: number,
  waterFloor: number,
  floodFloor?: Float32Array,
): readonly [number, number] => {
  const half = plan.span * 0.5;
  const [pa, pb] = [
    [plan.at[0] - plan.direction[0] * half, plan.at[1] - plan.direction[1] * half] as const,
    [plan.at[0] + plan.direction[0] * half, plan.at[1] + plan.direction[1] * half] as const,
  ];
  const endFloor = waterFloor > -1e5 ? Math.ceil(waterFloor - plan.profile.rounding) : -1e6;
  const cellSize = size / (gridSize - 1);
  const bankMin = (x: number, z: number): number => {
    const ff = floodFloor?.[worldGridIndex({ gridSize, size, cellSize }, x, z)] ?? -1e6;
    return Math.max(endFloor, ff > -1e5 ? Math.round(ff) : -1e6);
  };
  const maxDrop = Math.max(1, Math.floor(plan.span * Math.min(0.24, maxSlope * 0.72)));
  return balanceBankEnds(
    sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, pa[0], pa[1]),
    sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, pb[0], pb[1]),
    maxDrop,
    bankMin(pa[0], pa[1]),
    bankMin(pb[0], pb[1]),
  );
};

const snapBridgePlan = (plan: ResolvedBridgePlan) => {
  const cardinal = snapBridgeDirection(plan.direction[0], plan.direction[1]);
  const [cx, cz] = snapBridgeAt(plan.at);
  const span = snapEvenBridgeSpan(plan.span);
  const widthBlocks = Math.max(1, Math.round(plan.width));
  return {
    cardinal,
    cx,
    cz,
    span,
    widthBlocks,
    snapped: { ...plan, at: [cx, cz] as const, direction: cardinal.dir, span, width: widthBlocks },
  };
};

type Deck = WorldCompiledBridge & Required<Pick<WorldCompiledBridge, 'spanEndpoints' | 'deckY'>>;

const compileSingleBridge = (
  plan: ResolvedBridgePlan,
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
  maxSlope = 0.35,
  floodFloor?: Float32Array,
  waterLevel?: Float32Array,
  riverMask?: Float32Array,
): Deck => {
  const { cardinal, cx, cz, span, widthBlocks, snapped } = snapBridgePlan(plan);
  const halfSpan = Math.floor(span * 0.5);
  const waterFloor = sampleSpanWaterFloor(snapped, heights, waterLevel, riverMask, gridSize, size);
  const [bankA, bankB] = resolveBridgeBankEnds(
    snapped,
    heights,
    gridSize,
    size,
    chunkSize,
    maxSlope,
    waterFloor,
    floodFloor,
  );
  const bedH = sampleGridBilinear(heights, gridSize, size, cx, cz);
  const minWaterY = waterFloor > -1e5 ? Math.ceil(waterFloor) : -1e6;
  const bedTarget = plan.profile.bed_support || minWaterY <= -1e5 ? Math.round(bedH) : minWaterY;
  const deckY = Math.max(minWaterY, bankA, bankB, bedTarget);
  const endA: readonly [number, number] = [
    cx - cardinal.dir[0] * halfSpan,
    cz - cardinal.dir[1] * halfSpan,
  ];
  const endB: readonly [number, number] = [
    cx + cardinal.dir[0] * halfSpan,
    cz + cardinal.dir[1] * halfSpan,
  ];
  return {
    name: plan.name,
    roadName: plan.onRoad,
    position: [cx, deckY, cz],
    deckEnds: [deckY, deckY],
    direction: cardinal.dir,
    span,
    width: widthBlocks,
    profile: plan.profile,
    ...(plan.auto ? { auto: true } : {}),
    cardinalDeg: cardinal.deg,
    deckY,
    widthBlocks,
    spanEndpoints: [endA, endB],
    pierCoords: buildBridgePierCoords([cx, cz], cardinal.dir, span, plan.profile.supports),
  };
};

const stampBridgeEndHeight = (
  heights: Float32Array,
  gridSize: number,
  size: number,
  bx: number,
  bz: number,
  targetY: number,
  waterLevel?: Float32Array,
  riverMask?: Float32Array,
): void => {
  const half = size * 0.5;
  const cellSize = size / (gridSize - 1);
  const rCells = Math.ceil(2.2 / cellSize);
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((bx + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((bz + half) / cellSize)));
  for (let gz = Math.max(0, cz - rCells); gz <= Math.min(gridSize - 1, cz + rCells); gz += 1) {
    const wz = -half + gz * cellSize;
    for (let gx = Math.max(0, cx - rCells); gx <= Math.min(gridSize - 1, cx + rCells); gx += 1) {
      const wx = -half + gx * cellSize;
      const idx = gz * gridSize + gx;
      if (
        (riverMask?.[idx] ?? 0) >= 0.15 ||
        (waterLevel ? waterLevel[idx]! > heights[idx]! + 0.05 : false)
      ) {
        continue;
      }
      if (Math.hypot(wx - bx, wz - bz) <= 2.2) heights[idx] = targetY;
    }
  }
};

const orderBridgePlans = (
  plans: readonly ResolvedBridgePlan[],
  roads: ReadonlyMap<string, WorldCompiledRoad>,
): readonly ResolvedBridgePlan[] => {
  if (plans.length < 2) return plans;
  const grouped = new Map<string, ResolvedBridgePlan[]>();
  for (const plan of plans) {
    const group = grouped.get(plan.onRoad);
    if (group) group.push(plan);
    else grouped.set(plan.onRoad, [plan]);
  }
  return [...grouped.keys()]
    .sort()
    .flatMap((name) => orderRoadBridges(grouped.get(name)!, roads.get(name)?.points ?? []));
};

const connected = (prev: Deck, next: Deck): boolean => {
  if (prev.roadName !== next.roadName) return false;
  const [x, z] = prev.spanEndpoints[1];
  const [u, v] = next.spanEndpoints[0];
  return Math.hypot(x - u, z - v) < 16;
};

// Each flat deck imposes a lower bound on the entire contiguous run.
const resolveDeckGroups = (decks: Deck[]): void => {
  let start = 0;
  while (start < decks.length) {
    let end = start + 1;
    let deckY = decks[start]!.deckY;
    while (end < decks.length && connected(decks[end - 1]!, decks[end]!)) {
      deckY = Math.max(deckY, decks[end]!.deckY);
      end++;
    }
    for (let i = start; i < end; i++) {
      const deck = decks[i]!;
      if (deck.deckY === deckY) continue;
      const [x, , z] = deck.position;
      decks[i] = { ...deck, deckY, position: [x, deckY, z], deckEnds: [deckY, deckY] };
    }
    start = end;
  }
};

/**
 * Compiles authored + auto-synthesized `bridge` plans on final quantized terrain. Deck ends sit
 * on the exported voxel column tops at each bank so the deck profile meets the road without a ledge.
 */
export const compileExplicitBridges = (
  source: WorldSourceUnit,
  heights: Float32Array,
  roads: readonly WorldCompiledRoad[],
  gridSize: number,
  plans: readonly ResolvedBridgePlan[],
  floodFloor?: Float32Array,
  waterLevel?: Float32Array,
  riverMask?: Float32Array,
): readonly WorldCompiledBridge[] => {
  const { size, chunkSize } = source.terrain;
  const roadByName = new Map(roads.map((r) => [r.name, r]));
  const compiled = orderBridgePlans(plans, roadByName).map((plan) =>
    compileSingleBridge(
      plan,
      heights,
      gridSize,
      size,
      chunkSize,
      roadByName.get(plan.onRoad)?.maxSlopeLimit,
      floodFloor,
      waterLevel,
      riverMask,
    ),
  );
  resolveDeckGroups(compiled);
  for (const deck of compiled) {
    for (const [x, z] of deck.spanEndpoints) {
      stampBridgeEndHeight(heights, gridSize, size, x, z, deck.deckY, waterLevel, riverMask);
    }
  }
  return compiled;
};

export const compileExplicitPois = (
  source: WorldSourceUnit,
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
): readonly WorldCompiledPoi[] =>
  source.pois.map((p) => {
    const { name, asset, facingDeg, scale } = p;
    const geometry = groundGeometry(fixtures, asset, scale);
    const position = resolver.atContact(
      [p.at[0], p.at[2]],
      facingDeg,
      geometry,
      p.hasExplicitY ? p.at[1] : undefined,
    ).position;
    return { name, asset, facingDeg, scale, position };
  });

export const reserveExplicitPois = (
  source: WorldSourceUnit,
  pois: readonly WorldCompiledPoi[],
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
  file: string,
): void => {
  for (const [i, poi] of pois.entries()) {
    const violation = reservePoi(resolver, fixtures, poi);
    if (violation)
      failWorldLayout(
        file,
        source.pois[i]!.span,
        'a supported, unoccupied block placement',
        violation,
      );
  }
};
