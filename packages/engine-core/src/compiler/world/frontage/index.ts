/**
 * Public entry point for deterministic frontage, topology, network width, and lot solving.
 * Owner: compiler/world/frontage (#3717).
 * Guarantees: fixed widths by scale/rank, streets that never run side by side, every input path
 * and plaza present or an error naming it (a plaza with tolerance at the nearest fitting site,
 * reported when moved), land-first straight water bridges, automatic
 * local/central crossings and shoulders, one network distance from the plazas, exact lot counts
 * on land, shore or water (density sizes land yards only) that give every branch a house and then
 * fill outwards from the root, and branches that start near the root and end behind their last
 * house.
 */
import { assemble, edgesOf, trimBranches } from './assemble';
import { DEFAULT_MAX_CUT_FILL, fail, isSafeCoord } from './grid';
import { deepestLot, solveLots } from './lots';
import { solveNetwork } from './network';
import type { FrontageInput, FrontageResult, UsableGrid } from './types';

export {
  APPROACH_CLIMB_SLACK,
  BRANCH_STUB,
  BRANCH_TAIL,
  BRIDGE_DETOUR_FACTOR,
  DEFAULT_MAX_CUT_FILL,
  STREET_GAP,
  crossOffsets,
  regionTileOf,
  resolveStreetWidth,
  shoulderForRank,
} from './grid';
export type {
  Bounds2,
  Cardinal,
  Cell2,
  FailIds,
  FixturePlacement,
  FootprintEnvelope,
  FrontageError,
  FrontageErrorCode,
  FrontageInput,
  FrontageResult,
  LotBoundary,
  LotRequest,
  PathInput,
  PathRank,
  PlazaInput,
  PublicCell,
  PublicEdge,
  QuarterTurn,
  RegionTile,
  ShoulderCell,
  StreetLot,
  SurfaceKind,
  UsableGrid,
  WalkCell,
  Waterline,
  ZoneScale,
  ZoneSpec,
} from './types';

const validGrid = (g: UsableGrid): boolean => {
  const n = g.sizeX * g.sizeZ;
  return (
    isSafeCoord(g.minX) &&
    isSafeCoord(g.minZ) &&
    Number.isInteger(g.sizeX) &&
    Number.isInteger(g.sizeZ) &&
    g.sizeX > 0 &&
    g.sizeZ > 0 &&
    isSafeCoord(g.minX + g.sizeX) &&
    isSafeCoord(g.minZ + g.sizeZ) &&
    g.usable.length === n &&
    g.water.length === n &&
    g.heightTicks.length === n &&
    g.waterLevelTicks.length === n
  );
};
const badPlaza = (input: FrontageInput): string | null => {
  for (const pl of input.plazas ?? []) {
    if (!pl.size.every((v) => Number.isInteger(v) && v >= 1)) return pl.id;
    const { tolerance = 0 } = pl;
    if (!Number.isInteger(tolerance) || tolerance < 0) return pl.id;
    if (pl.center && (!Number.isInteger(pl.center.x) || !Number.isInteger(pl.center.z)))
      return pl.id;
  }
  return null;
};
/** Solves topology, public paths, plazas, global distances, fixtures, and exact-count lots. */
export const solveFrontage = (input: FrontageInput): FrontageResult => {
  const { grid, zone, tileBlocks, fixtureSpacing } = input;
  const cutFill = input.maxCutFill ?? DEFAULT_MAX_CUT_FILL;
  if (!Number.isInteger(input.seed)) return fail('invalid_input', 'invalid_seed');
  if (!Number.isInteger(tileBlocks) || tileBlocks < 1)
    return fail('invalid_input', 'invalid_tile_blocks');
  if (!Number.isInteger(cutFill) || cutFill < 0)
    return fail('invalid_input', 'invalid_max_cut_fill');
  if (!Number.isFinite(zone.density) || zone.density <= 0 || zone.density > 1) {
    return fail('invalid_input', 'invalid_density');
  }
  if (!validGrid(grid)) return fail('invalid_input', 'invalid_grid');
  if (fixtureSpacing !== undefined && (!Number.isInteger(fixtureSpacing) || fixtureSpacing < 1)) {
    return fail('invalid_input', 'invalid_fixture_spacing');
  }
  const badId = badPlaza(input);
  if (badId !== null) return fail('invalid_input', 'plaza_invalid', { pathId: badId });
  const net = solveNetwork(input, deepestLot(input));
  if (!net.ok) return net;
  const full = assemble(input, net.network, net.network.streets);
  if (!full.ok) return full;
  const lotRes = solveLots(input, cutFill, net.network, full.built);
  if (!lotRes.ok) return lotRes;
  const streets = trimBranches(grid, full.built, net.network, lotRes.lots);
  const trimmed = assemble(input, net.network, streets);
  if (!trimmed.ok) return trimmed;
  const { publicCells, shoulders, rootCell } = trimmed.built;
  const edges = edgesOf(input, trimmed.built, streets);
  const movedPlazas = net.network.plazas.flatMap(({ id, center }) => {
    const from = input.plazas?.find((p) => p.id === id)?.center ?? center;
    const [dx, dz] = [center.x - from.x, center.z - from.z];
    return dx || dz ? [{ id, dx, dz }] : [];
  });
  const moved = movedPlazas.length > 0 ? { movedPlazas } : {};
  return { ok: true, publicCells, shoulders, edges, lots: lotRes.lots, rootCell, ...moved };
};
