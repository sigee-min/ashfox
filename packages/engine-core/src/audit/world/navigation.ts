import type { WorldNavNode, WorldProduct } from '../../compiler/world/contract';
import { isTerrainWalkable, navSurfaceY } from '../../compiler/world/walkability';

const NAV_HEIGHT_TOLERANCE_M = 0.05;

/** Hard gate: every road/water crossing must be fully spanned by an authored bridge deck. */
export const checkRoadCrossings = (product: WorldProduct) => {
  const bad = product.crossings.filter((c) => !c.bridged);
  return {
    unbridged: bad.length,
    gate: {
      id: 'road_crossing' as const,
      passed: bad.length === 0,
      message:
        bad.length === 0
          ? `All ${product.crossings.length} road/water crossing(s) are spanned by a bridge deck.`
          : `Detected ${bad.length} unbridged road/water crossing(s): ${bad
              .map((c) => `${c.roadName} over ${c.riverId}`)
              .join(', ')}. Declare a bridge on the road or reroute it.`,
      targets: bad.map((c) => c.id),
    },
  };
};

const ferryRoadNames = (product: WorldProduct): ReadonlySet<string> =>
  new Set(product.roads.filter((r) => r.routeKind === 'ferry').map((r) => r.name));

const isUngroundedNode = (
  product: WorldProduct,
  ferries: ReadonlySet<string>,
  n: WorldNavNode,
): boolean => {
  if (n.kind === 'cave') return false;
  if (n.kind === 'junction' && ferries.has(n.id.split(':')[1] ?? '')) return false;
  const [x, y, z] = n.position;
  if (!isTerrainWalkable(product, x, z)) return true;
  return Math.abs(y - navSurfaceY(product, x, z)) > NAV_HEIGHT_TOLERANCE_M;
};

/**
 * Hard gate: every surface nav node stands on walkable, grounded nav surface (not in water, on a
 * cliff, or under/over the terrain), and every authored landmark and zone has a nav node.
 */
export const checkNavGrounding = (product: WorldProduct) => {
  const ids = new Set(product.navGraph.nodes.map((n) => n.id));
  const ferries = ferryRoadNames(product);
  const bad = [
    ...product.landmarks.map((lm) => `landmark:${lm.name}`).filter((id) => !ids.has(id)),
    ...product.zones.map((z) => `zone:${z.name}`).filter((id) => !ids.has(id)),
    ...product.navGraph.nodes.filter((n) => isUngroundedNode(product, ferries, n)).map((n) => n.id),
  ];
  return {
    id: 'nav_grounding' as const,
    passed: bad.length === 0,
    message:
      bad.length === 0
        ? `All ${product.navGraph.nodes.length} nav node(s) are grounded on walkable surface.`
        : `Detected ${bad.length} unreachable or ungrounded nav target(s): ${bad.join(', ')}.`,
    targets: bad,
  };
};
