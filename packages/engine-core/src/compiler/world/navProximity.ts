import { round2 } from '@ashfox/internal-contracts';
import type { WorldCompiledCave, WorldHeightfield, WorldNavEdge, WorldNavNode } from './contract';
import { sampleVoxelColumnElevation } from './noise';
import { WorldSpatialBins } from './spatialBins';
import { isWalkableLink, type WorldWalkContext } from './walkability';

const NAV_PROXIMITY_LIMIT_M = 48;
const NAV_BRIDGE_PROXIMITY_LIMIT_M = 72;
const NAV_PROXIMITY_EPS_M = 1e-6;

interface IndexedNavNode {
  readonly index: number;
  readonly node: WorldNavNode;
}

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
  a: WorldNavNode,
  b: WorldNavNode,
  edges: WorldNavEdge[],
): void => {
  if (isSameCave(a, b)) return;
  const dist = Math.hypot(b.position[0] - a.position[0], b.position[2] - a.position[2]);
  const limit =
    a.kind === 'bridge' || b.kind === 'bridge'
      ? NAV_BRIDGE_PROXIMITY_LIMIT_M
      : NAV_PROXIMITY_LIMIT_M;
  if (
    dist > limit ||
    !isWalkableLink(ctx, a.position[0], a.position[2], b.position[0], b.position[2], 0.5) ||
    !isWalkableLink(ctx, a.position[0], a.position[2], b.position[0], b.position[2], 1)
  ) {
    return;
  }
  edges.push({
    from: a.id,
    to: b.id,
    cost: round2(dist),
    kind: a.kind === 'bridge' || b.kind === 'bridge' ? 'bridge' : 'trail',
  });
};

/** Appends deterministic trail and bridge proximity edges using XZ spatial bins. */
export const appendProximityEdges = (
  ctx: WorldWalkContext,
  caves: readonly WorldCompiledCave[],
  nodes: readonly WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  const accessible: IndexedNavNode[] = [];
  let hasBridge = false;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (!isSurfaceAccessibleNode(ctx.heightfield, caves, node)) continue;
    if (node.kind === 'bridge') hasBridge = true;
    accessible.push({ index: i, node });
  }
  if (accessible.length < 2) return;

  const queryRadius = hasBridge ? NAV_BRIDGE_PROXIMITY_LIMIT_M : NAV_PROXIMITY_LIMIT_M;
  const pad = queryRadius + NAV_PROXIMITY_EPS_M;
  const bins = new WorldSpatialBins<IndexedNavNode>(queryRadius);
  for (const entry of accessible) {
    bins.addPoint(entry.node.position[0], entry.node.position[2], entry);
  }

  for (const a of accessible) {
    const candidates = bins.queryRadius(a.node.position[0], a.node.position[2], pad);
    for (const b of candidates) {
      if (b.index > a.index) tryConnectNavPair(ctx, a.node, b.node, edges);
    }
  }
};
