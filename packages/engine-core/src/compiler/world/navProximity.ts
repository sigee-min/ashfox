import { round2 } from '@ashfox/internal-contracts';
import type { WorldCompiledCave, WorldHeightfield, WorldNavEdge, WorldNavNode } from './contract';
import { sampleVoxelColumnElevation } from './noise';
import { WorldSpatialBins } from './spatialBins';
import { isWalkableLink, type WorldWalkContext } from './walkability';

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
): WorldSpatialBins<CavePortal> | undefined => {
  let bins: WorldSpatialBins<CavePortal> | undefined;
  for (const c of caves) {
    for (const p of c.portals) {
      bins ??= new WorldSpatialBins<CavePortal>(PORTAL_BIN_SPAN_M);
      const reach = p.radius + 2.5 + NAV_PROXIMITY_EPS_M;
      bins.add(
        {
          minX: p.position[0] - reach,
          maxX: p.position[0] + reach,
          minZ: p.position[2] - reach,
          maxZ: p.position[2] + reach,
        },
        p,
      );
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
  let portalBins: WorldSpatialBins<CavePortal> | undefined;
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
    const candidates = portalBins?.at(n.position[0], n.position[2]);
    if (candidates) {
      for (const item of candidates) {
        const p = item.value;
        if (
          Math.hypot(n.position[0] - p.position[0], n.position[2] - p.position[2]) <=
          p.radius + 2.5
        ) {
          cache[entry.index] = 1;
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
export const appendProximityEdges = (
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
