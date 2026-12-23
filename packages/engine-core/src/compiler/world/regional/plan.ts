/** The macro plan of a world: its terrain, surfaces and every zone, solved once. */
import { planGround } from './columns';
import { planFlights, type Flyer } from './flights';
import { contentOf } from './lookup';
import { resolveTerrain } from './terrain';
import { indexTiles } from './tiles';
import { RegionalFailure, type RegionalInput, type RegionalResult, type ZonePlan } from './types';
import { planZone, type ZoneStats } from './zone';

/** The weather of the look and the sound rules of the audio, where the world names them. */
const factsOf = ({ intent: { look, audio, span }, packs }: RegionalInput) => ({
  weather: look && contentOf(packs, look, 'look', span).look.weather,
  ambience: audio ? contentOf(packs, audio, 'audio', span).rules : [],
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
    const plan = {
      seed: terrain.seed,
      terrain: terrain.spec,
      summary: terrain.summary,
      ...facts,
      zones,
      flights,
      tiles: indexTiles(zones, flights, terrain.tileBlocks),
      stats,
    };
    return { ok: true, plan };
  } catch (error) {
    // A failed build publishes nothing.
    if (error instanceof RegionalFailure) return { ok: false, error: error.detail };
    throw error;
  }
};
