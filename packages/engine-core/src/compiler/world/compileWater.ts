import type { WorldSourceUnit } from '../../project/world/contract';
import { compileHydrology } from './hydrology';
import { applyPreHydrologySiteEnvelopes, computeFloodFloorGrid } from './hydroSite';
import { hasRoadNetwork } from './layout';
import type { generateMacroTerrain } from './macro';
import type { ResolvedWorldWaterLibrary } from './waterLook';
import { resolveWorldWaterBodies } from './waterLook';

/** Compiled hydrology grids and water features from the terrain hydrology stage. */
export type WorldHydrologyResult = ReturnType<typeof compileHydrology>;

const needsFloodFloor = (source: WorldSourceUnit): boolean =>
  source.settlements.length > 0 || source.boulevards.length > 0 || hasRoadNetwork(source);

/**
 * Applies pre-hydrology site envelopes, compiles rivers/lakes/water-level grids,
 * and computes the flood-floor surface used by settlement and road layout.
 */
export const runHydrologyStage = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  highRelief: boolean,
): { readonly hydro: WorldHydrologyResult; readonly floodFloor?: Float32Array } => {
  const { gridSize, cellSize, heights, moisture } = macro;
  const { size, seaLevel, hydrology, edge } = source.terrain;
  const siteLocked = applyPreHydrologySiteEnvelopes(source, heights, gridSize, size, cellSize);
  const hydro = compileHydrology(
    heights,
    moisture,
    gridSize,
    size,
    cellSize,
    seaLevel,
    hydrology,
    edge,
    siteLocked,
    highRelief,
  );
  if (!needsFloodFloor(source)) return { hydro };
  const floodFloor = computeFloodFloorGrid(
    heights,
    hydro.waterLevel,
    hydro.riverMask,
    seaLevel,
    gridSize,
    cellSize,
  );
  return { hydro, floodFloor };
};

/** Resolves all declarative water-body looks from the compiled heightfield, hydrology, and features. */
export const compileWorldWater = (
  source: WorldSourceUnit,
  env: Parameters<typeof resolveWorldWaterBodies>[1],
  water: ResolvedWorldWaterLibrary,
  file: string,
) => resolveWorldWaterBodies(source, env, water, file);
