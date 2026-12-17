import { round2 } from '@ashfox/internal-contracts';
import type { WorldCompiledSettlement, WorldNavEdge, WorldNavNode } from '../contract';
import { isWalkableLink, navSurfaceY, snapToWalkable, type WorldWalkContext } from '../walkability';

type NavPoint = readonly [number, number, number];
type VillageLane = NonNullable<WorldCompiledSettlement['village']>['lanes'][number];
type NavAnchor = { readonly id: string; readonly position: NavPoint };

const roundNavPoint = (p: NavPoint): NavPoint => [round2(p[0]), round2(p[1]), round2(p[2])];

const groundedPoint = (ctx: WorldWalkContext, x: number, z: number): NavPoint => {
  const rx = round2(x);
  const rz = round2(z);
  return [rx, round2(navSurfaceY(ctx, rx, rz)), rz];
};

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

const findDetourMidpoint = (ctx: WorldWalkContext, a: NavPoint, b: NavPoint): NavPoint | null => {
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dz);
  if (len < 1e-3) return null;
  const [rx, rz] = [-dz / len, dx / len];
  for (const t of [0.5, 0.35, 0.65]) {
    const mx = a[0] + dx * t;
    const mz = a[2] + dz * t;
    for (const lat of [4, -4, 8, -8, 13, -13, 18, -18, 24, -24]) {
      const snapped = snapToWalkable(ctx, mx + rx * lat, mz + rz * lat, 2);
      if (!snapped) continue;
      if (
        isWalkableLink(ctx, a[0], a[2], snapped[0], snapped[2]) &&
        isWalkableLink(ctx, snapped[0], snapped[2], b[0], b[2])
      ) {
        return roundNavPoint(snapped);
      }
    }
  }
  return null;
};

const linkWithFallbackDetour = (
  ctx: WorldWalkContext,
  prefix: string,
  from: NavAnchor,
  ent: NavAnchor,
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): boolean => {
  if (isWalkableLink(ctx, from.position[0], from.position[2], ent.position[0], ent.position[2])) {
    graph.edges.push({
      from: from.id,
      to: ent.id,
      cost: round2(
        Math.hypot(ent.position[0] - from.position[0], ent.position[2] - from.position[2]),
      ),
      kind: 'road',
    });
    return true;
  }
  const mid = findDetourMidpoint(ctx, from.position, ent.position);
  if (!mid) return false;
  const midId = `${prefix}:detour`;
  graph.nodes.push({ id: midId, kind: 'junction', position: mid });
  graph.edges.push(
    {
      from: from.id,
      to: midId,
      cost: round2(Math.hypot(mid[0] - from.position[0], mid[2] - from.position[2])),
      kind: 'road',
    },
    {
      from: midId,
      to: ent.id,
      cost: round2(Math.hypot(ent.position[0] - mid[0], ent.position[2] - mid[2])),
      kind: 'road',
    },
  );
  return true;
};

interface LaneChainDraft {
  readonly nodes: WorldNavNode[];
  readonly edges: WorldNavEdge[];
  readonly anchors: NavAnchor[];
}

const tryLinkEntryWaypoint = (
  ctx: WorldWalkContext,
  lanePrefix: string,
  cur: NavAnchor,
  entryPt: NavPoint,
  draft: LaneChainDraft,
): NavAnchor | null => {
  const entryId = `${lanePrefix}:entry`;
  const entry: NavAnchor = { id: entryId, position: entryPt };
  if (!linkWithFallbackDetour(ctx, `${lanePrefix}:e`, cur, entry, draft)) return null;
  draft.nodes.push({ id: entryId, kind: 'junction', position: entryPt });
  draft.anchors.push(entry);
  return entry;
};

const stageVillageLaneChain = (
  ctx: WorldWalkContext,
  lanePrefix: string,
  hub: NavAnchor,
  ent: NavAnchor,
  candidates: readonly NavPoint[],
  draft: LaneChainDraft,
): boolean => {
  let cur = hub;
  let startIdx = 0;
  let step = 0;
  while (startIdx < candidates.length) {
    const nextIdx = furthestWalkableIndex(ctx, cur.position, candidates, startIdx);
    if (nextIdx < 0) {
      const entry =
        startIdx === 0 && candidates.length > 1
          ? tryLinkEntryWaypoint(ctx, lanePrefix, cur, candidates[0]!, draft)
          : null;
      if (entry) {
        cur = entry;
        startIdx = 1;
        continue;
      }
      return linkWithFallbackDetour(ctx, lanePrefix, cur, ent, draft);
    }
    const isEnd = nextIdx === candidates.length - 1;
    const nextPos = candidates[nextIdx]!;
    const nextId = isEnd ? ent.id : `${lanePrefix}:${step}`;
    if (!isEnd) {
      draft.nodes.push({ id: nextId, kind: 'junction', position: nextPos });
      draft.anchors.push({ id: nextId, position: nextPos });
    }
    draft.edges.push({
      from: cur.id,
      to: nextId,
      cost: round2(Math.hypot(nextPos[0] - cur.position[0], nextPos[2] - cur.position[2])),
      kind: 'road',
    });
    cur = { id: nextId, position: nextPos };
    startIdx = nextIdx + 1;
    step += 1;
  }
  return cur.id === ent.id;
};

const appendVillageLaneChain = (
  ctx: WorldWalkContext,
  lanePrefix: string,
  hub: NavAnchor,
  ent: NavAnchor,
  candidates: readonly NavPoint[],
  streetAnchors: NavAnchor[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): boolean => {
  const draft: LaneChainDraft = { nodes: [], edges: [], anchors: [] };
  if (!stageVillageLaneChain(ctx, lanePrefix, hub, ent, candidates, draft)) return false;
  graph.nodes.push(...draft.nodes);
  graph.edges.push(...draft.edges);
  streetAnchors.push(...draft.anchors);
  return true;
};

const findWalkableAnchor = (
  ctx: WorldWalkContext,
  anchors: readonly NavAnchor[],
  target: NavPoint,
): NavAnchor | null => {
  let best: NavAnchor | null = null;
  let bestDist = Infinity;
  for (const a of anchors) {
    const d = Math.hypot(a.position[0] - target[0], a.position[2] - target[2]);
    if (d < bestDist && isWalkableLink(ctx, a.position[0], a.position[2], target[0], target[2])) {
      bestDist = d;
      best = a;
    }
  }
  return best;
};

const findNearestNavAnchor = (
  ctx: WorldWalkContext,
  anchors: readonly NavAnchor[],
  target: NavPoint,
): NavAnchor => findWalkableAnchor(ctx, anchors, target) ?? anchors[0]!;

const linkStreetLanePoints = (
  ctx: WorldWalkContext,
  settlementName: string,
  lane: VillageLane,
  startAnchor: NavAnchor,
  streetAnchors: NavAnchor[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): void => {
  let prev = startAnchor;
  lane.points.forEach((pt, idx) => {
    const snapped = snapToWalkable(ctx, pt[0], pt[2], 4);
    if (!snapped) return;
    const pos = roundNavPoint(snapped);
    if (Math.hypot(pos[0] - prev.position[0], pos[2] - prev.position[2]) < 1.5) return;
    let from = prev;
    if (!isWalkableLink(ctx, from.position[0], from.position[2], pos[0], pos[2])) {
      const alt = findWalkableAnchor(ctx, streetAnchors, pos);
      if (alt) {
        from = alt;
      } else {
        const nid = `street:${settlementName}:${lane.id}:${idx}`;
        if (!linkWithFallbackDetour(ctx, nid, from, { id: nid, position: pos }, graph)) return;
        graph.nodes.push({ id: nid, kind: 'junction', position: pos });
        prev = { id: nid, position: pos };
        streetAnchors.push(prev);
        return;
      }
    }
    const nid = `street:${settlementName}:${lane.id}:${idx}`;
    graph.nodes.push({ id: nid, kind: 'junction', position: pos });
    graph.edges.push({
      from: from.id,
      to: nid,
      cost: round2(Math.hypot(pos[0] - from.position[0], pos[2] - from.position[2])),
      kind: 'road',
    });
    prev = { id: nid, position: pos };
    streetAnchors.push(prev);
  });
};

const tryAttachStreetLane = (
  ctx: WorldWalkContext,
  settlementName: string,
  lane: VillageLane,
  hub: NavAnchor,
  streetAnchors: NavAnchor[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
  forceAttach: boolean,
): boolean => {
  const p0 = groundedPoint(ctx, lane.points[0]![0], lane.points[0]![2]);
  const pLast = groundedPoint(
    ctx,
    lane.points[lane.points.length - 1]![0],
    lane.points[lane.points.length - 1]![2],
  );
  const a0 = findWalkableAnchor(ctx, streetAnchors, p0);
  const a1 = a0 ? null : findWalkableAnchor(ctx, streetAnchors, pLast);
  if (!a0 && !a1 && !forceAttach) return false;
  const ordered = a1 ? { ...lane, points: [...lane.points].reverse() } : lane;
  linkStreetLanePoints(ctx, settlementName, ordered, a0 ?? a1 ?? hub, streetAnchors, graph);
  return true;
};

const appendStreetGraphLanes = (
  ctx: WorldWalkContext,
  s: WorldCompiledSettlement,
  hub: NavAnchor,
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): NavAnchor[] => {
  const streetAnchors: NavAnchor[] = [hub];
  const streetLanes = (s.village?.lanes ?? []).filter((l) => !l.targetAlias && l.points.length > 0);
  const done = new Set<string>();
  for (let pass = 0; pass < 3; pass += 1) {
    for (const lane of streetLanes) {
      if (
        !done.has(lane.id) &&
        tryAttachStreetLane(ctx, s.name, lane, hub, streetAnchors, graph, pass === 2)
      ) {
        done.add(lane.id);
      }
    }
  }
  return streetAnchors;
};

interface PendingEntrance {
  readonly alias: string;
  readonly ent: NavAnchor;
  readonly candidates: readonly NavPoint[];
}

const selectSpreadAnchors = (
  anchors: readonly NavAnchor[],
  target: NavPoint,
  limit: number,
  minSpacing: number,
): readonly NavAnchor[] => {
  const sorted = [...anchors].sort(
    (a, b) =>
      Math.hypot(a.position[0] - target[0], a.position[2] - target[2]) -
      Math.hypot(b.position[0] - target[0], b.position[2] - target[2]),
  );
  const picked: NavAnchor[] = [];
  for (const cand of sorted) {
    if (
      picked.some(
        (p) =>
          Math.hypot(p.position[0] - cand.position[0], p.position[2] - cand.position[2]) <
          minSpacing,
      )
    ) {
      continue;
    }
    picked.push(cand);
    if (picked.length >= limit) break;
  }
  return picked;
};

const linkPendingOne = (
  ctx: WorldWalkContext,
  settlementName: string,
  p: PendingEntrance,
  streetAnchors: NavAnchor[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): boolean => {
  const target = p.candidates[0] ?? p.ent.position;
  for (const anchor of selectSpreadAnchors(streetAnchors, target, 16, 3.5)) {
    if (
      appendVillageLaneChain(
        ctx,
        `lane:${settlementName}:${p.alias}:r2`,
        anchor,
        p.ent,
        p.candidates,
        streetAnchors,
        graph,
      )
    ) {
      return true;
    }
  }
  return selectSpreadAnchors(streetAnchors, p.ent.position, 16, 3.5).some((a) =>
    linkWithFallbackDetour(ctx, `lane:${settlementName}:${p.alias}:d`, a, p.ent, graph),
  );
};

const retryPendingEntrances = (
  ctx: WorldWalkContext,
  settlementName: string,
  pending: readonly PendingEntrance[],
  streetAnchors: NavAnchor[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): void => {
  for (const p of pending) {
    if (linkPendingOne(ctx, settlementName, p, streetAnchors, graph)) streetAnchors.push(p.ent);
  }
};

/** Appends street-graph junctions and door connector links for a declarative village. */
export const appendVillageNav = (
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
    groundedPoint(ctx, s.village.plazaCenter[0], s.village.plazaCenter[1]);
  const lanesByAlias = new Map(
    s.village.lanes.filter((l) => l.targetAlias).map((l) => [l.targetAlias!, l]),
  );
  const graph = { nodes, edges };
  const streetAnchors = appendStreetGraphLanes(ctx, s, { id: hubId, position: hubPos }, graph);
  const pending: PendingEntrance[] = [];
  for (const p of s.placements) {
    const door = p.doorThreshold ?? [p.position[0], p.position[2]];
    const entId = `entrance:${s.name}:${p.alias}`;
    const entPos = roundNavPoint(
      snapToWalkable(ctx, door[0], door[1], 3) ?? groundedPoint(ctx, door[0], door[1]),
    );
    nodes.push({ id: entId, kind: 'junction', position: entPos });
    const entAnchor: NavAnchor = { id: entId, position: entPos };
    const lane = lanesByAlias.get(p.alias);
    const startPt = lane?.points[0]
      ? groundedPoint(ctx, lane.points[0][0], lane.points[0][2])
      : entPos;
    const anchor = findNearestNavAnchor(ctx, streetAnchors, startPt);
    const candidates = collectVillageLaneWaypoints(ctx, lane, anchor.position, entPos);
    if (
      appendVillageLaneChain(
        ctx,
        `lane:${s.name}:${p.alias}`,
        anchor,
        entAnchor,
        candidates,
        streetAnchors,
        graph,
      )
    ) {
      streetAnchors.push(entAnchor);
    } else {
      pending.push({ alias: p.alias, ent: entAnchor, candidates });
    }
  }
  retryPendingEntrances(ctx, s.name, pending, streetAnchors, graph);
};
