import { ZERO_SPAN } from './presetScope';
import { settlementWindows } from './settlementThemes';
import { compileExplicitPois, reserveExplicitPois } from './poi';
import { addStructures, placementViolations } from './placementFacts';
import { PlacementResolver } from './placement';
import type { FixtureCatalog } from './village/propCatalog';
import { resolveWorldCameraViews } from '../camera/views';
import { validateTerrain } from './biomeProfiles';
import { type WorldSourceUnit } from '../../project/world/contract';
import { resolveSettings } from '../../settings';
import { compileBiomesAndSplatmap } from './biome';
import { furnishBoulevards, compileBoulevards } from './boulevardStage';
import { compileSubterraneanCaves } from './subterranean';
import { compileWorldCivilBlocks } from './civilBlocks';
import { compileWorldFeatures } from './compileFeatures';
import type { WorldProduct } from './contract';
import { compileWorldFloraFields } from './flora/product';
import { compileWorldZones } from './encounters';
import { applyTerrainErosion } from './erosion';
import { compileHydrology, type WorldHydrologyResult } from './hydrology';
import { applyPreHydrologySiteEnvelopes, computeFloodFloorGrid } from './hydroSite';
import { resolveWorldWaterBodies } from './waterLook';
import { buildWorldLandUseMask } from './landUse';
import { compileRoadNetwork, hasRoadNetwork } from './layout';
import { generateWorldScatter } from './scatter';
import { generateMacroTerrain } from './macro';
import { compileNavGraph } from './navGraph';
import { hasHighReliefRegion } from './relief';
import {
  compileCivilSettlements,
  finalizeCivilSettlements,
  prepareVillageSurfaces,
  type VillageTerrainEnv,
} from './village';
import { collectStructureLighting, compileLivingWorldState } from './worldState';
import { assertTreePoiClearance, assertWorldTreeImports, importedTreeSpecies } from './treeImports';
import type { WorldTreeCatalog } from './treeVariant';
import { assertWorldNaturalImports } from './naturalImports';
import { failWorldBounds, failWorldImport } from '../../project/world/parseSpec';
import { attachBridgeKits, cutBridgeBanks } from './bridgeKit';
import { attachFortKits, kitLookup } from './kitStamp';
import {
  serializeLayoutCatalogs,
  placementFixtures,
  type WorldCompileInputs,
} from './compileCatalogs';
const buildHeightfield = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  { roadMask, roadSurface, roadTiles, roadBindings }: ReturnType<typeof compileTerrainLayout>,
  hydro: WorldHydrologyResult,
  bio: ReturnType<typeof compileBiomesAndSplatmap>,
  cavePortalMask: Uint8Array,
  skylight: Float32Array,
) => ({
  size: source.terrain.size,
  chunkSize: source.terrain.chunkSize,
  chunksPerAxis: Math.round(source.terrain.size / source.terrain.chunkSize),
  chunkQuads: source.terrain.chunkQuads,
  gridSize: macro.gridSize,
  cellSize: macro.cellSize,
  seaLevel: source.terrain.seaLevel,
  oceanFloor: source.terrain.oceanFloor,
  heightMin: bio.heightMin,
  heightMax: bio.heightMax,
  heights: macro.heights,
  normals: bio.normals,
  temperature: macro.temperature,
  moisture: macro.moisture,
  climates: macro.climates,
  climateProfiles: macro.climateProfiles,
  primaryClimate: macro.primaryClimate,
  biomeProfiles: bio.biomeProfiles,
  biomes: bio.biomes,
  splatmap: bio.splatmap,
  roadMask,
  roadSurface,
  roadTiles,
  roadBindings,
  riverMask: hydro.riverMask,
  waterLevel: hydro.waterLevel,
  cavePortalMask,
  skylight,
});
const compileBiomesAndScatter = (
  profiles: WorldCompileInputs['civilProfiles'],
  bio: ReturnType<typeof compileBiomesAndSplatmap>,
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: WorldHydrologyResult,
  feat: ReturnType<typeof compileLayoutFeatures>['feat'],
  roadMask: Float32Array,
  growth: WorldProduct['growth'],
  trees: WorldTreeCatalog,
  fixtures: FixtureCatalog,
) => {
  const { settlements, roads, caves, cavePortalMask, pois } = feat;
  const landUse = buildWorldLandUseMask({
    gridSize: macro.gridSize,
    size: source.terrain.size,
    cellSize: macro.cellSize,
    heights: macro.heights,
    seaLevel: source.terrain.seaLevel,
    riverMask: hydro.riverMask,
    waterLevel: hydro.waterLevel,
    roadMask,
    settlements,
  });
  const scatters = generateWorldScatter(
    profiles,
    source,
    settlements,
    roads,
    macro.heights,
    bio.normals,
    bio.biomes,
    macro.climates,
    hydro.riverMask,
    hydro.waterLevel,
    macro.gridSize,
    landUse,
    caves,
    cavePortalMask,
    importedTreeSpecies(growth, trees),
    growth,
    pois,
    fixtures,
    feat.resolver,
  );
  return { bio, landUse, scatters };
};
const compileWorldPlayLayer = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  layout: ReturnType<typeof compileTerrainLayout>,
) => {
  const {
    hydro,
    bio,
    feat,
    settlements,
    civil: { civilBlocks },
  } = layout;
  const heightfield = buildHeightfield(
    source,
    macro,
    layout,
    hydro,
    bio,
    feat.cavePortalMask,
    feat.skylight,
  );
  const zones = compileWorldZones(
    source,
    macro.heights,
    bio.normals,
    hydro.waterLevel,
    settlements,
    macro.gridSize,
  );
  const navGraph = compileNavGraph(
    heightfield,
    settlements,
    feat.roads,
    feat.bridges,
    feat.caves,
    feat.landmarks,
    zones,
    civilBlocks,
  );
  return { heightfield, zones, navGraph, presentClimates: bio.presentClimates };
};
const createVillageEnv = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: WorldHydrologyResult,
  protection: Pick<VillageTerrainEnv, 'floodFloor'>,
  lockedPads: Uint8Array,
  inputs: WorldCompileInputs,
) => {
  const { gridSize, cellSize, heights } = macro;
  const roadMask = new Float32Array(gridSize * gridSize);
  const roadSurface = new Uint8Array(gridSize * gridSize);
  const { fixtures, resolved } = placementFixtures(source, inputs);
  const env = {
    chunkSize: source.terrain.chunkSize,
    fixtures,
    growth: inputs.ambient.growth,
    kits: inputs.ambient.kits,
    roadBindings: inputs.civilProfiles.roadBindings,
    roadTiles: {} as Record<number, { code: number; tile: string }>,
    curbProfile: {
      height: inputs.civilProfiles.themes.boulevard.curb,
      cells: {} as Record<number, number>,
    },
    propDensity: resolveSettings(inputs.settings).world.village.prop_density,
    heights,
    baseHeights:
      source.settlements.length || source.roads.length || source.boulevards.length
        ? Float32Array.from(heights)
        : heights,
    riverMask: hydro.riverMask,
    waterLevel: hydro.waterLevel,
    ...protection,
    lockedPads,
    roadMask,
    roadSurface,
    gridSize,
    size: source.terrain.size,
    cellSize,
    seaLevel: source.terrain.seaLevel,
  } satisfies VillageTerrainEnv;
  return { env, resolved, roadMask, roadSurface };
};
const villageAssetOptions = (inputs: WorldCompileInputs) => ({
  growth: inputs.ambient.growth,
  available: importedTreeSpecies(inputs.ambient.growth, inputs.trees ?? {}),
  shrubs: Object.keys(inputs.naturalProps ?? {}).some(
    (id) => inputs.ambient.growth.families[id]?.species === 'shrub',
  ),
  file: inputs.file,
});
const compileSettlementAndRoadPass = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: WorldHydrologyResult,
  protection: Pick<VillageTerrainEnv, 'floodFloor'>,
  lockedPads: Uint8Array,
  inputs: WorldCompileInputs,
) => {
  const { gridSize, cellSize, heights } = macro;
  const terrain = createVillageEnv(source, macro, hydro, protection, lockedPads, inputs);
  const { env, roadMask, roadSurface } = terrain;
  const villages = compileCivilSettlements(source, env, inputs.structures, inputs.file);
  const cavePass = compileSubterraneanCaves(
    inputs.civilProfiles.cave,
    source,
    heights,
    gridSize,
    source.terrain.size,
    cellSize,
    villages.settlements,
    inputs.file,
  );
  const roadNet = compileRoadNetwork(
    source,
    villages.settlements,
    lockedPads,
    heights,
    roadMask,
    roadSurface,
    { ...hydro, ...protection },
    gridSize,
    cellSize,
    inputs.file,
    inputs.civilProfiles,
    cavePass.caves,
  );
  prepareVillageSurfaces(villages.settlements, villages.planned, env, roadNet.roads);
  const { boulevards, streetwalls } = compileBoulevards(source, env, villages.planned, inputs);
  return {
    ...terrain,
    planned: villages.planned,
    settlements: [...villages.settlements, ...streetwalls],
    roadNet,
    cavePass,
    boulevards,
    baseHeights: env.baseHeights,
  };
};

const compileLayoutCivilBlocks = (
  source: WorldSourceUnit,
  file: string,
  structures: NonNullable<WorldProduct['structures']>,
  pass: ReturnType<typeof compileSettlementAndRoadPass>,
  feat: ReturnType<typeof compileWorldFeatures>,
  bio: ReturnType<typeof compileBiomesAndSplatmap>,
) =>
  compileWorldCivilBlocks({
    rejectFoundation: rejectWorldBounds(file),
    settlements: feat.settlements,
    structures,
    bridges: feat.bridges,
    roads: feat.roads,
    caves: feat.caves,
    heights: pass.env.heights,
    baseHeights: pass.baseHeights,
    roadMask: pass.roadMask,
    roadSurface: pass.roadSurface,
    roadBindings: pass.env.roadBindings,
    biomes: bio.biomes,
    biomeProfiles: bio.biomeProfiles,
    riverMask: pass.env.riverMask,
    waterLevel: pass.env.waterLevel,
    seaLevel: source.terrain.seaLevel,
    cavePortalMask: feat.cavePortalMask,
    gridSize: pass.env.gridSize,
    size: source.terrain.size,
    chunkSize: source.terrain.chunkSize,
  });

const rejectWorldBounds =
  (file: string) =>
  (name: string, expected: string): never =>
    failWorldBounds(file, ZERO_SPAN, expected, name);

/** Resolves imported fort/bridge kit aliases; a missing kit fails closed on the world. */
const worldKitLookup = (inputs: WorldCompileInputs) =>
  kitLookup(inputs.structures, (alias) =>
    failWorldImport(
      inputs.file,
      ZERO_SPAN,
      `an imported ${alias.split('.')[0]} kit structure exporting the stamped design`,
      `${alias} not imported`,
    ),
  );

const compileLayoutFeatures = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  sediment: Float32Array,
  hydro: WorldHydrologyResult,
  protection: Pick<VillageTerrainEnv, 'floodFloor'>,
  pass: ReturnType<typeof compileSettlementAndRoadPass>,
  inputs: WorldCompileInputs,
) => {
  const { gridSize, cellSize, heights, size, lockedPads } = pass.env;
  const reject = rejectWorldBounds(inputs.file);
  const { stampKits } = inputs;
  const raw = compileWorldFeatures(source, heights, gridSize, size, cellSize, hydro, {
    rejectBridge: reject,
    settlements: pass.settlements,
    roadNet: pass.roadNet,
    lockedPads,
    roadSurface: pass.roadSurface,
    roadMask: pass.roadMask,
    ...protection,
    cavePass: pass.cavePass,
  });
  const { structures, catalogs } = serializeLayoutCatalogs(inputs, raw.settlements);
  const resolver = new PlacementResolver(pass.env, { source, ...catalogs });
  const kit = worldKitLookup(inputs);
  cutBridgeBanks(raw.bridges, stampKits, pass.env, reject);
  const bio = compileBiomesAndSplatmap(
    inputs.civilProfiles,
    macro.heights,
    macro.temperature,
    macro.moisture,
    macro.climates,
    hydro.riverMask,
    macro.erosionField,
    sediment,
    macro.gridSize,
    macro.cellSize,
    source.terrain.seaLevel,
  );
  const bridges = attachBridgeKits(raw.bridges, stampKits, pass.env, kit, reject);
  const issues = addStructures(resolver, raw.settlements, structures, bridges);
  if (issues.length) throw new Error(inputs.file + ' ' + issues[0]);
  const settlements = attachFortKits(raw.settlements, kit, pass.env, resolver, stampKits.fort);
  const layout = { ...raw, settlements, bridges };
  const planned = compileLayoutCivilBlocks(source, inputs.file, structures, pass, layout, bio);
  const civil = {
    ...planned,
    civilBlocks: resolver.addCivil(planned.civilBlocks).civilBlocks,
  };
  const pois = compileExplicitPois(source, resolver, pass.env.fixtures);
  assertTreePoiClearance(source, pois, settlements, raw.roads, pass.env, inputs.file);
  reserveExplicitPois(source, pois, resolver, pass.env.fixtures, inputs.file);
  const dressed = finalizeCivilSettlements(
    layout.settlements,
    pass.planned,
    { ...pass.env, cavePortalMask: layout.cavePortalMask },
    layout.roads,
    villageAssetOptions(inputs),
    resolver,
  );
  const feat = {
    ...layout,
    ...furnishBoulevards(pass.boulevards, source, pass.env, resolver, inputs, {
      pois,
      roads: layout.roads,
      settlements: dressed,
    }),
    resolver,
    settlements: dressed,
  };
  assertTreePoiClearance(
    source,
    feat.pois,
    feat.settlements,
    feat.roads,
    { ...pass.env, chunkSize: source.terrain.chunkSize },
    inputs.file,
  );
  return { feat, civil, catalogs, bio };
};

const compileTerrainLayout = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  sediment: Float32Array,
  inputs: WorldCompileInputs,
  highRelief: boolean,
) => {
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
  const needsFloodFloor =
    source.settlements.length > 0 || source.boulevards.length > 0 || hasRoadNetwork(source);
  const protection = needsFloodFloor
    ? {
        floodFloor: computeFloodFloorGrid(
          heights,
          hydro.waterLevel,
          hydro.riverMask,
          seaLevel,
          gridSize,
          cellSize,
        ),
      }
    : {};
  const lockedPads = new Uint8Array(macro.gridSize * macro.gridSize);
  const pass = compileSettlementAndRoadPass(source, macro, hydro, protection, lockedPads, inputs);
  const layout = compileLayoutFeatures(source, macro, sediment, hydro, protection, pass, inputs);
  const { feat, bio } = layout;
  const bioScatter = compileBiomesAndScatter(
    inputs.civilProfiles,
    bio,
    source,
    macro,
    hydro,
    feat,
    pass.roadMask,
    inputs.ambient.growth,
    inputs.trees ?? {},
    pass.env.fixtures,
  );
  return {
    settlements: feat.settlements,
    boulevards: feat.boulevards,
    roadTiles: pass.env.roadTiles,
    roadBindings: pass.env.roadBindings,
    curbProfile: pass.env.curbProfile,
    fixtures: pass.resolved,
    hydro,
    roadMask: pass.roadMask,
    roadSurface: pass.roadSurface,
    ...layout,
    ...bioScatter,
  };
};

const compileGroundLayer = (source: WorldSourceUnit, inputs: WorldCompileInputs) => {
  assertWorldTreeImports(inputs.ambient.growth, source, inputs.trees ?? {}, inputs.file);
  assertWorldNaturalImports(inputs.ambient.growth, source, inputs.naturalProps ?? {}, inputs.file);
  const highRelief = hasHighReliefRegion(source.regions);
  const macro = generateMacroTerrain(inputs.civilProfiles, source, highRelief);
  const sediment = applyTerrainErosion(
    macro.heights,
    macro.gridSize,
    macro.cellSize,
    source.terrain.erosion,
    source.terrain.seed,
    highRelief,
  );
  const compiled = compileTerrainLayout(source, macro, sediment, inputs, highRelief);
  return { macro, compiled };
};

/** Compiles a parsed `WorldSourceUnit` into a deterministic 1m-quantized voxel `WorldProduct`. */
const checkedWorld = (file: string, product: WorldProduct): WorldProduct => {
  const problem = placementViolations(product)[0];
  if (problem) throw new Error(file + ' ' + problem);
  return product;
};
export const compileWorld = (source: WorldSourceUnit, inputs: WorldCompileInputs): WorldProduct => {
  validateTerrain(inputs.civilProfiles, source, inputs.file);
  source = inputs.civilProfiles.themes.resolve(source, inputs.file);
  const { plants } = inputs.ambient;
  const flora = compileWorldFloraFields(inputs.floraSprites, plants, source.floraQueries);
  const cameraViews = resolveWorldCameraViews(source, inputs);
  const { macro, compiled } = compileGroundLayer(source, inputs);
  const play = compileWorldPlayLayer(source, macro, compiled);
  const { hydro, feat, settlements, catalogs } = compiled;
  const living = compileLivingWorldState(
    inputs.look,
    inputs.ambient,
    inputs.ambience,
    {
      fixtures: compiled.fixtures,
      heightfield: play.heightfield,
      settlements,
      bridges: feat.bridges,
      civilBlocks: compiled.civil.civilBlocks,
    },
    feat.pois,
    feat.landmarks,
    compiled.scatters,
    {
      presentClimates: play.presentClimates,
      themes: inputs.civilProfiles.themes,
      rivers: hydro.rivers,
      waterfalls: feat.waterfalls,
      shoreMasks: hydro,
      boulevards: compiled.boulevards,
      steadyLights:
        compiled.boulevards.length > 0 &&
        inputs.civilProfiles.themes.boulevard.features.steady_lights,
    },
    feat.caves,
    collectStructureLighting(settlements, catalogs.structures),
  );
  return checkedWorld(inputs.file, {
    kind: 'world',
    curbProfile: compiled.curbProfile,
    stampKits: inputs.stampKits,
    fixtures: compiled.fixtures,
    id: source.id,
    source,
    look: inputs.look,
    cameraViews,
    water: resolveWorldWaterBodies(
      source,
      { heightfield: play.heightfield, ...hydro, ...feat, settlements },
      inputs.water,
      inputs.file,
    ),
    ...catalogs,
    ...(inputs.models?.size ? { models: inputs.models } : {}),
    ...flora,
    heightfield: play.heightfield,
    landUse: compiled.landUse,
    lakes: compiled.hydro.lakes,
    rivers: compiled.hydro.rivers,
    waterfalls: compiled.feat.waterfalls,
    crossings: compiled.feat.crossings,
    bridges: feat.bridges,
    caves: compiled.feat.caves,
    pois: compiled.feat.pois,
    landmarks: compiled.feat.landmarks,
    settlements: settlementWindows(settlements, inputs.look.anchorStage),
    roads: compiled.feat.roads,
    boulevards: compiled.boulevards,
    scatters: compiled.scatters,
    zones: play.zones,
    civilBlocks: compiled.civil.civilBlocks,
    z3Civil: compiled.civil.z3Civil,
    ...living,
    navGraph: play.navGraph,
    climateOrder: inputs.civilProfiles.labels,
  });
};
