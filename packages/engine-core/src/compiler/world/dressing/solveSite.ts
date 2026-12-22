import type { WorldCompiledPoi } from '../contract';
import type { PlacementResolver } from '../placement';
import { reservePoi } from '../placementFacts';
import { formatPoleConflict, poleClassOf } from '../streetOccupancy';
import { radiusBounds, WorldSpatialBins } from '../spatialBins';
import type { FixtureCatalog } from '../village/propCatalog';
import type { Xz } from '../village/contract';
import type { PropPose } from '../village/propSite';
import type { Request } from './kits';
type Cells = Iterable<PropPose>;

const buildGapBins = (used: readonly Xz[], gap: number): WorldSpatialBins<Xz> | undefined => {
  if (!gap || used.length === 0) return undefined;
  const bins = new WorldSpatialBins<Xz>(Math.max(1, gap));
  for (const pt of used) bins.addPoint(pt[0], pt[1], pt);
  return bins;
};

function* available(
  cells: Iterator<PropPose>,
  bins: WorldSpatialBins<Xz> | undefined,
  gap: number,
) {
  for (let step = cells.next(); !step.done; step = cells.next()) {
    const [x, z] = step.value.at;
    if (
      !gap ||
      !bins ||
      !bins.someBounds(radiusBounds(x, z, gap), ([a, b]) => Math.hypot(x - a, z - b) < gap)
    )
      yield step.value;
  }
}

/** A site shares one count and one bounded spacing check across all candidate groups. */
export const solveSite = (item: Request, used: Xz[] = []) => {
  let remaining = item.count?.[0] ?? Infinity;
  const gap = item.spacing ?? 0;
  let bins: WorldSpatialBins<Xz> | undefined;
  return (
    poses: Cells,
    place: (available: Cells, index: number) => PropPose | null,
    repeats = 1,
  ) => {
    const cells = poses[Symbol.iterator]();
    let placed = 0;
    while (remaining && placed < repeats) {
      if (gap && !bins && used.length > 0) bins = buildGapBins(used, gap);
      const pose = place(available(cells, bins, gap), placed);
      if (!pose) break;
      if (gap) {
        used.push(pose.at);
        if (!bins) bins = new WorldSpatialBins<Xz>(Math.max(1, gap));
        bins.addPoint(pose.at[0], pose.at[1], pose.at);
      }
      placed++;
      remaining--;
    }
    return placed;
  };
};

/** A measured site has one fixed pose. Preserve the resolver's conflict for the placement report. */
export const reserveMeasuredSite = (
  item: Request,
  used: Xz[],
  prop: WorldCompiledPoi,
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
) => {
  const [x, , z] = prop.position;
  const poleClass = poleClassOf(fixtures, prop.asset);
  if (poleClass) {
    const occ = {
      id: prop.name,
      asset: prop.asset,
      poleClass,
      origin: 'generated' as const,
      zoneKind: 'route' as const,
      x,
      z,
      routeDistanceM: 0,
      ...(item.spacing ? { minSpacingM: item.spacing } : {}),
    };
    const conflict = resolver.streetOccupancy.check(occ);
    if (conflict) return formatPoleConflict(conflict);
    const reason = reservePoi(resolver, fixtures, prop);
    if (!reason) resolver.streetOccupancy.reserve(occ);
    return reason;
  }
  const solve = solveSite(item, used);
  let reason: string | null = 'site spacing';
  solve([{ at: [x, z], facingDeg: prop.facingDeg }], (cells) => {
    const pose = cells[Symbol.iterator]().next().value;
    if (!pose) return null;
    reason = reservePoi(resolver, fixtures, prop);
    return reason ? null : pose;
  });
  return reason;
};
