/** The macro plan of a world: its terrain, surfaces and every zone, solved once. */
import { STREAM_FLOW_THRESHOLD_M2 } from '../regions';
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
  type ZonePlan,
} from './types';
import { planZone, type ZoneStats } from './zone';

/** The weather of the look and the sound rules of the audio, where the world names them. */
const factsOf = ({ intent: { look, audio, span }, packs }: RegionalInput) => ({
  weather: look && contentOf(packs, look, 'look', span).look.weather,
  ambience: audio ? contentOf(packs, audio, 'audio', span).rules : [],
});

/** Sound rules that no listener of this world can satisfy, at whatever height it is. */
const unheardRules = (
  { intent }: RegionalInput,
  { ambience, summary, tiles }: Pick<RegionalPlan, 'ambience' | 'summary' | 'tiles'>,
): RegionalPlan['warnings'] => {
  const wet = () =>
    summary.lakes.length > 0 ||
    summary.isSea.some((sea) => sea === 1) ||
    summary.flowM2.some((flow) => flow >= STREAM_FLOW_THRESHOLD_M2);
  const built = () => [...tiles.values()].some((tile) => tile.structures.length > 0);
  return ambience.flatMap((rule) => {
    const { nearWaterMeters: near, aboveMeters = -Infinity, belowMeters = Infinity } = rule;
    const lacking =
      (aboveMeters >= belowMeters && 'height') ||
      (near !== undefined && !wet() && 'water') ||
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

export const planRegionalWorld = (input: RegionalInput): RegionalResult => {
  try {
    const terrain = resolveTerrain(input.intent, input.packs);
    const facts = { ...planGround(input), ...factsOf(input) };
    const stats: ZoneStats = {
      frontageSolves: 0,
      accessBatches: 0,
      barredEntries: 0,
      portChanges: 0,
      terrainTiles: 0,
      largestZoneCells: 0,
      skippedSpacings: 0,
    };
    const zones: ZonePlan[] = [];
    const ordered = [...input.intent.zones].sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
    const flyers: Flyer[] = [];
    for (const zone of ordered) {
      const planned = planZone(input, terrain, zone, zones, stats);
      zones.push(planned.zone);
      flyers.push(...planned.flyers);
    }
    const flights = planFlights(terrain, zones, flyers);
    const laidOut = {
      seed: terrain.seed,
      terrain: terrain.spec,
      summary: terrain.summary,
      ...facts,
      surfaces: scaledPlants(facts.surfaces, input.floraDensity),
      zones,
      start: planStart(input.intent, zones),
      flights,
      tiles: indexTiles(zones, flights, terrain.tileBlocks),
      stats,
    };
    const plan = { ...laidOut, warnings: unheardRules(input, laidOut) };
    return { ok: true, plan };
  } catch (error) {
    // A failed build publishes nothing.
    if (error instanceof RegionalFailure) return { ok: false, error: error.detail };
    throw error;
  }
};
