const HEX_PACKING_AREA_FACTOR = Math.sqrt(3) * 0.5;
export const SCATTER_AREA_UNIT_M2 = 140;
/** Sites up to this packing capacity receive full packing-scaled demand; larger sites taper to `SCATTER_AREA_UNIT_M2`. */
const SMALL_SITE_FULL_CELLS = 128;
const SMALL_SITE_TAPER_SPAN = 128;

interface ScatterDemandInput {
  readonly eligibleAreaM2: number;
  readonly requestedDensity: number;
  readonly minSpacingM: number;
  readonly footprintRadiusM: number;
  readonly availablePlacements: number;
  readonly hardCap: number;
}

interface ScatterDemandResult {
  readonly requestedCount: number;
  readonly feasibleCount: number;
  readonly packingCapacity: number;
  readonly effectiveSpacingM: number;
}

/**
 * Derives deterministic scatter demand and feasibility from eligible area, authored density,
 * minimum spacing, asset footprint, available placement slots, and hard caps.
 *
 * Uses hexagonal packing cell area `(sqrt(3)/2) * max(minSpacing, 2 * radius, 1)^2` so small
 * eligible sites do not collapse under coarse rounding while zero density, empty terrain,
 * footprint limits, spacing, and hard caps are strictly honored.
 */
export const resolveScatterDemand = (input: ScatterDemandInput): ScatterDemandResult => {
  const {
    eligibleAreaM2,
    requestedDensity,
    minSpacingM,
    footprintRadiusM,
    availablePlacements,
    hardCap,
  } = input;
  const radius = Number.isFinite(footprintRadiusM) && footprintRadiusM > 0 ? footprintRadiusM : 0;
  const spacing = Number.isFinite(minSpacingM) && minSpacingM > 0 ? minSpacingM : 0;
  const effectiveSpacingM = Math.max(spacing, radius * 2, 1);
  if (
    !Number.isFinite(requestedDensity) ||
    requestedDensity <= 0 ||
    !Number.isFinite(eligibleAreaM2) ||
    eligibleAreaM2 <= 0 ||
    availablePlacements <= 0 ||
    hardCap <= 0
  ) {
    return { requestedCount: 0, feasibleCount: 0, packingCapacity: 0, effectiveSpacingM };
  }
  const footprintAreaM2 = Math.PI * radius * radius;
  if (eligibleAreaM2 < footprintAreaM2) {
    return { requestedCount: 0, feasibleCount: 0, packingCapacity: 0, effectiveSpacingM };
  }
  const packingCellAreaM2 = HEX_PACKING_AREA_FACTOR * effectiveSpacingM * effectiveSpacingM;
  const packingCapacity = Math.max(1, Math.floor(eligibleAreaM2 / packingCellAreaM2));
  const areaScaled = (eligibleAreaM2 * requestedDensity) / SCATTER_AREA_UNIT_M2;
  const packingScaled = (eligibleAreaM2 * requestedDensity) / packingCellAreaM2;
  // Lift small eligible sites toward geometric packing density while letting large worlds honor
  // the calibrated SCATTER_AREA_UNIT_M2 budget so dense chunk GLBs stay within byte budgets.
  const t = (packingCapacity - SMALL_SITE_FULL_CELLS) / SMALL_SITE_TAPER_SPAN;
  const smallSiteWeight = t <= 0 ? 1 : t >= 1 ? 0 : 1 - t;
  const blended = areaScaled + Math.max(0, packingScaled - areaScaled) * smallSiteWeight;
  const requestedCount = Math.round(blended);
  const feasibleCount = Math.min(requestedCount, packingCapacity, availablePlacements, hardCap);
  return {
    requestedCount,
    feasibleCount,
    packingCapacity,
    effectiveSpacingM,
  };
};
