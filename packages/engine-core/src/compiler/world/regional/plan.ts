/** The macro plan of a world: its terrain, surfaces and every zone, solved once. */
import {
  normalizeTerrain,
  riversBeyond,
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
import { resolveTerrain, type WorldTerrain } from './terrain';
import { indexTiles } from './tiles';
import {
  RegionalFailure,
  type RegionalInput,
  type RegionalPlan,
  type RegionalResult,
  type StructureShapeGrid,
  type ZonePlan,
} from './types';
import { lightZones } from './roadLights';
import { dressZone, layZone, type ZoneStats } from './zone';

/** The weather of the look and the sound rules of the audio, where the world names them. */
const factsOf = ({ intent: { look, audio, span }, packs }: RegionalInput) => ({
  weather: look && contentOf(packs, look, 'look', span).look.weather,
  ambience: audio ? contentOf(packs, audio, 'audio', span).rules : [],
});

/**
 * The sea where ground can lie under its level, also beyond the grid, a lake where the catchment
 * holds one and a stream where a river is declared or enough water gathers to carve one.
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
    [
      WATER_STREAM,
      !!spec.rivers?.length ||
        (!spec.waterPolicy && summary.flowM2.some((flow) => flow >= STREAM_FLOW_THRESHOLD_M2)),
    ],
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

/** The declaration in metres. The world block is read before its `block`, in millimetres. */
export const declaredOf = ({ intent }: RegionalInput) => ({
  above: intent.eye_above! / 1000,
  width: intent.travel![0] / 1000,
  depth: intent.travel![1] / 1000,
});

/** How far from the terrain centre the ground has to go on, in blocks, for a covered world. */
function planExterior(input: RegionalInput, domain: WorldTerrain, shore: number) {
  // Scene resolution diagnoses incomplete declarations with the resolved haze.
  if (!input.intent.travel) return;
  const terrain = normalizeTerrain(domain.spec);
  const { baseElevationTicks: base, reliefTicks: relief, seaLevelTicks: sea } = terrain;
  const ridges = terrain.landforms.filter((landform) => landform.kind === 'ridge');
  // Ridges that share a column have discs that meet, so no column rises above this.
  const ridge = Math.max(
    0,
    ...ridges.map((one) =>
      ridges
        .filter((o) => Math.hypot(o.x - one.x, o.z - one.z) < o.radiusBlocks + one.radiusBlocks)
        .reduce((sum, o) => sum + o.deltaTicks, 0),
    ),
  );
  const top = Math.max(sea, base + relief + ridge, domain.field.top) / 2;
  // Beyond the landforms the ground is the base and its relief, and water lies at the sea or above.
  const far = Math.min(sea, base - relief) / 2;
  const { above, width, depth } = declaredOf(input);
  const rise = top + above / terrain.blockMeters - far;
  const travel = Math.max(width, depth) / 2 / terrain.blockMeters;
  const features = terrain.landforms.map(
    (l) => Math.max(Math.abs(l.x), Math.abs(l.z)) + l.radiusBlocks,
  );
  const reach = Math.max(travel + input.intent.projection_scale! * rise, ...features);
  const { minTx, maxTx, minTz, maxTz, tileBlocks } = terrain;
  const rootLevel = Math.ceil(
    Math.log2(Math.max(-minTx, maxTx, -minTz, maxTz, reach / tileBlocks)),
  );
  const rivers = riversBeyond(terrain, domain.summary, 2 ** rootLevel * tileBlocks, domain.work);
  domain.work.geology.clear();
  // One padded raster and bank pass at a time. Exterior bank sections share this window.
  const side = tileBlocks + 2 * Math.max(1, shore);
  const padded = side + 2 * Math.ceil(6 / terrain.blockMeters);
  domain.work.charge(
    0,
    0,
    0,
    (37 + (rivers.rings.length ? 128 : 0)) * padded ** 2 + 22 * side ** 2,
  );
  return { rootLevel, rivers };
}

function embeddedObjectGrids(input: RegionalInput, zones: readonly ZonePlan[]) {
  const grids = new Map<string, StructureShapeGrid>();
  const add = (id: string, file: string) => {
    if (grids.has(id)) return;
    const source = input.objectOf(file);
    if ('voxels' in source && (source.originY ?? 0) < 0) grids.set(id, source);
  };
  for (const zone of zones) for (const [id, file] of zone.kit) add(id, file);
  for (const { use, span } of [
    ...input.intent.populates,
    ...input.intent.ats.filter((b) => b.use.kind !== 'structure'),
  ]) {
    if (use.kind === 'block') continue;
    const kind = use.kind === 'actor' || use.kind === 'light' ? use.kind : 'prop';
    add(use.id, contentOf(input.packs, use, kind, span).object);
  }
  return grids;
}

export const planRegionalWorld = (input: RegionalInput): RegionalResult => {
  try {
    const terrain = resolveTerrain(input.intent, input.packs);
    const { ground, surfaces } = planGround(input, terrain);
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
    const sited = zones.length;
    const laid = ordered(zoneOrder, input.intent.places).map((zone) => {
      const planned = layZone(input, terrain, zone, zones, stats);
      zones.push(planned.zone);
      flyers.push(...planned.flyers);
      heard.push(...planned.warnings);
      return planned;
    });
    const lit = lightZones(input, zones.slice(0, sited), laid);
    zones.splice(sited, laid.length, ...lit.laid.map(({ zone }) => zone));
    heard.push(...lit.warnings);
    for (const [at, planned] of lit.laid.entries()) {
      const others = zones.filter((_, other) => other !== sited + at);
      const dressed = dressZone(input, planned, others);
      zones[sited + at] = dressed.zone;
      heard.push(...dressed.warnings);
    }
    const flights = planFlights(terrain, zones, flyers);
    const grids = new Map(structureSources(input).map(([id, { grid }]) => [id, grid]));
    const laidOut = {
      seed: terrain.seed,
      terrain: terrain.spec,
      field: { ...terrain.field, ...factsOf(input) },
      summary: terrain.summary,
      exterior: planExterior(input, terrain, ground.shoreBlocks),
      ground,
      surfaces: scaledPlants(surfaces, input.floraDensity),
      zones,
      start: planStart(input.intent, zones),
      waterKinds: waterKindsOf(terrain),
      flights,
      tiles: indexTiles(
        grids,
        zones,
        flights,
        terrain.tileBlocks,
        embeddedObjectGrids(input, zones),
      ),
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
