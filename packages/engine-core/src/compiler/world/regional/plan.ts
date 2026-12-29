/** The macro plan of a world: its terrain, surfaces and every zone, solved once. */
import {
  normalizeTerrain,
  STREAM_FLOW_THRESHOLD_M2,
  WATER_LAKE,
  WATER_OCEAN,
  WATER_STREAM,
} from '../regions';
import { defaultProfile, profilesOf } from './media';
import { exactSites, ordered } from './sites';
import { proveRoutes } from './portal';
import { planGround } from './columns';
import { planFlights, type Flyer } from './flights';
import { contentOf } from './lookup';
import { planStart } from './startView';
import { resolveTerrain } from './terrain';
import { indexTiles } from './tiles';
import {
  RegionalFailure,
  type RegionalInput,
  type RegionalPlan,
  type RegionalResult,
} from './types';
import { planZone, type ZoneStats } from './zone';

/** The weather of the look and the sound rules of the audio, where the world names them. */
const factsOf = ({ intent: { look, audio, span }, packs }: RegionalInput) => ({
  weather: look && contentOf(packs, look, 'look', span).look.weather,
  ambience: audio ? contentOf(packs, audio, 'audio', span).rules : [],
});

/**
 * The sea where ground can lie under its level, also beyond the grid, a lake where the catchment
 * holds one and a stream where enough water gathers.
 */
const waterKindsOf = ({ spec, summary, field }: ReturnType<typeof resolveTerrain>): number[] => {
  const terrain = normalizeTerrain(spec);
  const basins = terrain.landforms
    .filter((landform) => landform.kind === 'basin')
    .reduce((sum, landform) => sum + Math.abs(landform.deltaTicks), 0);
  const lowest = terrain.baseElevationTicks - terrain.reliefTicks - basins;
  const found: [number, boolean][] = [
    [WATER_OCEAN, lowest < terrain.seaLevelTicks || summary.isSea.some((sea) => sea === 1)],
    [WATER_LAKE, summary.lakes.length > 0],
    [WATER_STREAM, summary.flowM2.some((flow) => flow >= STREAM_FLOW_THRESHOLD_M2)],
  ];
  const profiles = profilesOf(field.fills);
  return [
    ...found.flatMap(([kind, present]) =>
      present || field.fills.some((v) => defaultProfile(v) === kind) ? [kind] : [],
    ),
    ...profiles.map((_, i) => 4 + i),
  ];
};

/** Sound rules that no listener of this world can satisfy, at whatever height it is. */
const unheardRules = (
  { intent }: RegionalInput,
  { field: { ambience }, waterKinds, tiles }: Pick<RegionalPlan, 'field' | 'waterKinds' | 'tiles'>,
): RegionalPlan['warnings'] => {
  const built = () => [...tiles.values()].some((tile) => tile.structures.length > 0);
  return ambience.flatMap((rule) => {
    const { nearWaterMeters: near, aboveMeters = -Infinity, belowMeters = Infinity } = rule;
    const lacking =
      (aboveMeters >= belowMeters && 'height') ||
      (near !== undefined && waterKinds.length === 0 && 'water') ||
      (rule.space === 'inside' && !built() && 'building');
    if (!lacking) return [];
    const message = `${rule.name} matches no ${lacking} in ${intent.name}`;
    const at = { code: 'ambience.unmatched', file: intent.sourcePath, message };
    return [{ severity: 'warning' as const, ...at }];
  });
};

/** The chance of the ground plants of every pack, times the factor of the author, at most 1. */
const scaledPlants = (surfaces: RegionalPlan['surfaces'], factor = 1): RegionalPlan['surfaces'] =>
  surfaces.map((surface) => {
    const { decoration } = surface;
    if (!decoration || factor === 1) return surface;
    const density = Math.min(1, decoration.density * factor);
    return { ...surface, decoration: { ...decoration, density } };
  });

export function structureSources({ intent, packs }: RegionalInput) {
  const structures = intent.places.flatMap(({ use, span }) =>
    use.map((ref) => ({ use: ref, span })),
  );
  for (const { use, span } of intent.ats)
    if (use.kind === 'structure') structures.push({ use, span });
  return structures.map(
    ({ use, span }) => [use.id, contentOf(packs, use, 'structure', span)] as const,
  );
}

export const planRegionalWorld = (input: RegionalInput): RegionalResult => {
  try {
    const terrain = resolveTerrain(input.intent, input.packs);
    const { ground, surfaces } = planGround(input, terrain.spec.id);
    const stats: ZoneStats = {
      frontageSolves: 0,
      portChanges: 0,
      terrainTiles: 0,
      largestZoneCells: 0,
      skippedSpacings: 0,
    };
    const zones = exactSites(input, terrain);
    const zoneOrder = [...input.intent.zones].sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
    const flyers: Flyer[] = [];
    const heard: RegionalPlan['warnings'][number][] = [];
    for (const zone of ordered(zoneOrder, input.intent.places)) {
      const planned = planZone(input, terrain, zone, zones, stats);
      zones.push(planned.zone);
      flyers.push(...planned.flyers);
      heard.push(...planned.warnings);
    }
    const flights = planFlights(terrain, zones, flyers);
    const grids = new Map(structureSources(input).map(([id, { grid }]) => [id, grid]));
    const laidOut = {
      seed: terrain.seed,
      terrain: terrain.spec,
      field: { ...terrain.field, ...factsOf(input) },
      summary: terrain.summary,
      ground,
      surfaces: scaledPlants(surfaces, input.floraDensity),
      zones,
      start: planStart(input.intent, zones),
      waterKinds: waterKindsOf(terrain),
      flights,
      tiles: indexTiles(grids, zones, flights, terrain.tileBlocks),
      stats,
    };
    const plan = { ...laidOut, warnings: [...heard, ...unheardRules(input, laidOut)] };
    proveRoutes(input, plan, grids);
    return { ok: true, plan };
  } catch (error) {
    // A failed build publishes nothing.
    if (error instanceof RegionalFailure) return { ok: false, error: error.detail };
    throw error;
  }
};
