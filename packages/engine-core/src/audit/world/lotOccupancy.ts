import type { WorldCompiledSettlement } from '../../compiler/world/contract';

/** Building lots of a settlement and how many of them a building stands on. */
export const measureLotOccupancy = (
  s: WorldCompiledSettlement,
): { readonly lots: number; readonly filled: number } => {
  const housed = new Set(s.placements.flatMap((p) => (p.parcelId ? [p.parcelId] : [])));
  const fields = new Set((s.village?.farmPlots ?? []).map((f) => f.id));
  const lots = (s.village?.parcels ?? []).filter((p) => !fields.has(p.id));
  return { lots: lots.length, filled: lots.filter((p) => housed.has(p.id)).length };
};
