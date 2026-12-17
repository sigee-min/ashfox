import type { WorldCompiledParcel, WorldCompiledPlacement } from '../contract';
import { placementBounds, placementsOverlap, type PlacementBox } from '../footprint';
import { WorldBoundsIndex, type WorldXzBounds } from '../spatialBins';
import type { PlannedPlacementEntry } from './contract';

export const parcelBox = (
  p: Pick<WorldCompiledParcel, 'center' | 'streetFacingDeg' | 'width' | 'depth'>,
): PlacementBox => ({
  position: [p.center[0], 0, p.center[1]],
  facingDeg: p.streetFacingDeg,
  footprint: [p.width, p.depth],
});

/** Keep the graph's live entry list and the bounds used by site probes in the same order. */
export class LocalSites {
  private readonly buildings: PlannedPlacementEntry[] = [];
  private readonly lots: WorldCompiledParcel[] = [];
  private placements = new WorldBoundsIndex<WorldCompiledPlacement>();
  private readonly plots = new WorldBoundsIndex<PlacementBox>();

  get entries(): readonly PlannedPlacementEntry[] {
    return this.buildings;
  }

  get parcels(): readonly WorldCompiledParcel[] {
    return this.lots;
  }

  addEntry(entry: PlannedPlacementEntry): void {
    this.buildings.push(entry);
    this.placements.add(placementBounds(entry.placement), entry.placement);
  }

  addParcel(parcel: WorldCompiledParcel): void {
    this.lots.push(parcel);
    const box = parcelBox(parcel);
    this.plots.add(placementBounds(box), box);
  }

  sortEntries(order: ReadonlyMap<string, number>): void {
    this.buildings.sort(
      (a, b) => (order.get(a.placement.alias) ?? 0) - (order.get(b.placement.alias) ?? 0),
    );
    this.placements = new WorldBoundsIndex();
    for (const { placement } of this.buildings)
      this.placements.add(placementBounds(placement), placement);
  }

  hitsParcel(box: PlacementBox): boolean {
    return this.plots.some(placementBounds(box), (other) => placementsOverlap(box, other));
  }

  some(
    box: PlacementBox,
    accept: (placement: WorldCompiledPlacement, bounds: WorldXzBounds) => boolean,
  ): boolean {
    return this.placements
      .query(placementBounds(box))
      .some(({ value, bounds }) => accept(value, bounds));
  }
}
