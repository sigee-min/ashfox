import { compileExplicitPois, reserveExplicitPois } from './poi';
import { addStructures, placementViolations } from './placementFacts';
import { PlacementResolver } from './placement';
import type { FixtureCatalog } from './village/propCatalog';
import { resolveWorldCameraViews } from '../camera/views';
import { WORLD_CLIMATES, type WorldSourceUnit } from '../../project/world/contract';
import { DEFAULT_ASHFOX_SETTINGS, resolveSettings } from '../../settings';
import { compileBiomesAndSplatmap } from './biome';
import { furnishBoulevards, compileBoulevards } from './boulevardStage';
import { compileCaves } from './carve';
import { compileWorldCivilBlocks } from './civilBlocks';
import { compileWorldFeatures } from './compileFeatures';
import type { WorldCompiledSettlement, WorldProduct, WorldZ3VoxelBlock } from './contract';
import { compileWorldFloraFields } from './flora/product';
import { compileWorldZones } from './encounters';
import { applyTerrainErosion } from './erosion';
import { compileWorldWater, runHydrologyStage, type WorldHydrologyResult } from './compileWater';
import { buildWorldLandUseMask } from './landUse';
import { compileRoadNetwork } from './layout';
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
import { compileWorldLivingState } from './compileLivingState';
import { TREE_SPECIES_IDS } from './treeCatalog';
import { assertTreePoiClearance, assertWorldTreeImports, importedTreeSpecies } from './treeImports';
import type { WorldTreeCatalog } from './treeVariant';
import { assertWorldNaturalImports } from './naturalImports';
import { failWorldBounds, failWorldImport } from '../../project/world/parseSpec';
import { attachBridgeKits, cutBridgeBanks } from './bridgeKit';
import { attachFortKits, kitLookup } from './kitStamp';
import { serializeWorldCatalogs, worldFixtures, type WorldCompileInputs } from './compileCatalogs';

const buildHeightfield = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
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
  biomes: bio.biomes,
  splatmap: bio.splatmap,
  roadMask,
  roadSurface,
  riverMask: hydro.riverMask,
  waterLevel: hydro.waterLevel,
  cavePortalMask,
  skylight,
});

const compileBiomesAndScatter = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: WorldHydrologyResult,
  sediment: Float32Array,
  feat: { readonly pois: WorldProduct['pois'] } & Pick<
    ReturnType<typeof compileWorldFeatures>,
    'settlements' | 'roads' | 'caves' | 'cavePortalMask'
  >,
  resolver: PlacementResolver,
  roadMask: Float32Array,
  trees: WorldTreeCatalog,
  fixtures: FixtureCatalog,
) => {
  const { settlements, roads, caves, cavePortalMask, pois } = feat;
  const bio = compileBiomesAndSplatmap(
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
    TREE_SPECIES_IDS.filter((id) => trees[id] !== undefined),
    pois,
    fixtures,
    resolver,
  );
  return { bio, landUse, scatters };
};

const compileWorldPlayLayer = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  hydro: WorldHydrologyResult,
  bio: ReturnType<typeof compileBiomesAndSplatmap>,
  feat: ReturnType<typeof compileWorldFeatures>,
  settlements: readonly WorldCompiledSettlement[],
  civilBlocks: readonly WorldZ3VoxelBlock[],
) => {
  const heightfield = buildHeightfield(
    source,
    macro,
    roadMask,
    roadSurface,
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
  return { heightfield, zones, navGraph };
};

const createVillageEnv = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: WorldHydrologyResult,
  floodFloor: Float32Array,
  lockedPads: Uint8Array,
  inputs: WorldCompileInputs,
): {
  env: VillageTerrainEnv & { readonly fixtures: FixtureCatalog };
  roadMask: Float32Array;
  roadSurface: Uint8Array;
} => {
  const { gridSize, cellSize, heights } = macro;
  const roadMask = new Float32Array(gridSize * gridSize);
  const roadSurface = new Uint8Array(gridSize * gridSize);
  const env = {
    chunkSize: source.terrain.chunkSize,
    fixtures: worldFixtures(source, inputs.structures, inputs.file, inputs.models),
    heights,
    baseHeights:
      source.settlements.length || source.roads.length || source.boulevards.length
        ? Float32Array.from(heights)
        : heights,
    riverMask: hydro.riverMask,
    waterLevel: hydro.waterLevel,
    floodFloor,
    lockedPads,
    roadMask,
    roadSurface,
    gridSize,
    size: source.terrain.size,
    cellSize,
    seaLevel: source.terrain.seaLevel,
  };
  return { env, roadMask, roadSurface };
};

const villageAssetOptions = (inputs: WorldCompileInputs) => ({
  available: importedTreeSpecies(inputs.trees ?? {}),
  shrubs: inputs.naturalProps?.shrub_hedge !== undefined,
  file: inputs.file,
});

const compileSettlementAndRoadPass = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: WorldHydrologyResult,
  floodFloor: Float32Array,
  lockedPads: Uint8Array,
  inputs: WorldCompileInputs,
) => {
  const { gridSize, cellSize, heights } = macro;
  const terrain = createVillageEnv(source, macro, hydro, floodFloor, lockedPads, inputs);
  const { env, roadMask, roadSurface } = terrain;
  const defaultDressing = inputs.settings
    ? resolveSettings(inputs.settings).world.village.dressing
    : DEFAULT_ASHFOX_SETTINGS.world.village.dressing;
  const villages = compileCivilSettlements(
    source,
    env,
    inputs.structures,
    defaultDressing,
    inputs.file,
  );
  const cavePass = compileCaves(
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
    { ...hydro, floodFloor },
    gridSize,
    cellSize,
    inputs.file,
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
  inputs: WorldCompileInputs,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: WorldHydrologyResult,
  pass: ReturnType<typeof compileSettlementAndRoadPass>,
  feat: ReturnType<typeof compileWorldFeatures>,
) =>
  compileWorldCivilBlocks({
    rejectFoundation: rejectWorldBounds(inputs.file),
    settlements: feat.settlements,
    structures: inputs.structures,
    bridges: feat.bridges,
    roads: feat.roads,
    caves: feat.caves,
    heights: macro.heights,
    baseHeights: pass.baseHeights,
    roadMask: pass.roadMask,
    roadSurface: pass.roadSurface,
    riverMask: hydro.riverMask,
    waterLevel: hydro.waterLevel,
    seaLevel: source.terrain.seaLevel,
    cavePortalMask: feat.cavePortalMask,
    gridSize: macro.gridSize,
    size: source.terrain.size,
    chunkSize: source.terrain.chunkSize,
  });

const WORLD_HEAD_SPAN = {
  start: { line: 1, column: 1, offset: 0 },
  end: { line: 1, column: 1, offset: 0 },
};

const rejectWorldBounds =
  (file: string) =>
  (name: string, expected: string): never =>
    failWorldBounds(file, WORLD_HEAD_SPAN, expected, name);

/** Resolves imported fort/bridge kit aliases; a missing kit fails closed on the world. */
const worldKitLookup = (inputs: WorldCompileInputs) =>
  kitLookup(inputs.structures, (alias) =>
    failWorldImport(
      inputs.file,
      WORLD_HEAD_SPAN,
      `an imported ${alias.split('.')[0]} kit structure exporting the stamped design`,
      `${alias} not imported`,
    ),
  );

const compileLayoutFeatures = (
  macro: ReturnType<typeof generateMacroTerrain>,
  source: WorldSourceUnit,
  hydro: WorldHydrologyResult,
  floodFloor: Float32Array,
  pass: ReturnType<typeof compileSettlementAndRoadPass>,
  inputs: WorldCompileInputs,
) => {
  const { gridSize, cellSize, heights, size, lockedPads } = pass.env;
  const raw = compileWorldFeatures(source, heights, gridSize, size, cellSize, hydro, {
    rejectBridge: rejectWorldBounds(inputs.file),
    settlements: pass.settlements,
    roadNet: pass.roadNet,
    lockedPads,
    roadSurface: pass.roadSurface,
    roadMask: pass.roadMask,
    floodFloor,
    cavePass: pass.cavePass,
  });
  const { structures, catalogs } = serializeWorldCatalogs(inputs);
  const resolver = new PlacementResolver(pass.env, { source, ...catalogs });
  const kit = worldKitLookup(inputs);
  cutBridgeBanks(raw.bridges, pass.env, rejectWorldBounds(inputs.file));
  const bridges = attachBridgeKits(raw.bridges, pass.env, kit, rejectWorldBounds(inputs.file));
  const issues = addStructures(resolver, raw.settlements, structures ?? {}, bridges);
  if (issues.length) throw new Error(inputs.file + ' ' + issues[0]);
  const settlements = attachFortKits(raw.settlements, kit, pass.env, resolver);
  const layout = { ...raw, settlements, bridges };
  const planned = compileLayoutCivilBlocks(source, inputs, macro, hydro, pass, layout);
  const civil = { ...planned, civilBlocks: resolver.addCivil(planned.civilBlocks).civilBlocks };
  const pois = compileExplicitPois(source, resolver, pass.env.fixtures);
  assertTreePoiClearance(source, pois, settlements, raw.roads, pass.env, inputs.file);
  reserveExplicitPois(source, pois, resolver, pass.env.fixtures, inputs.file);
  const features = { ...layout, pois };
  const boulevards = furnishBoulevards(pass.boulevards, source, pass.env, resolver, inputs.file);
  const dressed = finalizeCivilSettlements(
    features.settlements,
    pass.planned,
    { ...pass.env, cavePortalMask: features.cavePortalMask },
    features.roads,
    villageAssetOptions(inputs),
    resolver,
  );
  const feat = {
    ...features,
    boulevards,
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
  return { feat, civil };
};

const compileTerrainLayout = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  sediment: Float32Array,
  inputs: WorldCompileInputs,
  highRelief: boolean,
) => {
  const { hydro, floodFloor } = runHydrologyStage(source, macro, highRelief);
  const lockedPads = new Uint8Array(macro.gridSize * macro.gridSize);
  const pass = compileSettlementAndRoadPass(source, macro, hydro, floodFloor, lockedPads, inputs);
  const { feat, civil } = compileLayoutFeatures(macro, source, hydro, floodFloor, pass, inputs);
  const bioScatter = compileBiomesAndScatter(
    source,
    macro,
    hydro,
    sediment,
    feat,
    feat.resolver,
    pass.roadMask,
    inputs.trees ?? {},
    pass.env.fixtures,
  );
  return {
    settlements: feat.settlements,
    boulevards: feat.boulevards,
    fixtures: pass.env.fixtures,
    hydro,
    roadMask: pass.roadMask,
    roadSurface: pass.roadSurface,
    feat,
    civil,
    ...bioScatter,
  };
};

const compileGroundLayer = (source: WorldSourceUnit, inputs: WorldCompileInputs) => {
  assertWorldTreeImports(source, inputs.trees ?? {}, inputs.file);
  assertWorldNaturalImports(source, inputs.naturalProps ?? {}, inputs.file);
  const highRelief = hasHighReliefRegion(source.regions);
  const macro = generateMacroTerrain(source, highRelief);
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
  const flora = compileWorldFloraFields(inputs.floraSprites);
  const cameraViews = resolveWorldCameraViews(source, inputs);
  const { macro, compiled } = compileGroundLayer(source, inputs);
  const play = compileWorldPlayLayer(
    source,
    macro,
    compiled.roadMask,
    compiled.roadSurface,
    compiled.hydro,
    compiled.bio,
    compiled.feat,
    compiled.settlements,
    compiled.civil.civilBlocks,
  );
  const { structures, catalogs } = serializeWorldCatalogs(inputs);
  const { hydro, feat, settlements } = compiled;
  const { worldState, ambience } = compileWorldLivingState(inputs, compiled, play, structures);
  return checkedWorld(inputs.file, {
    kind: 'world',
    fixtures: compiled.fixtures,
    id: source.id,
    source,
    look: inputs.look,
    cameraViews,
    water: compileWorldWater(
      source,
      { heightfield: play.heightfield, ...hydro, ...feat, settlements },
      inputs.water,
    ),
    ...catalogs,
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
    settlements: compiled.settlements,
    roads: compiled.feat.roads,
    boulevards: compiled.boulevards,
    scatters: compiled.scatters,
    zones: play.zones,
    civilBlocks: compiled.civil.civilBlocks,
    z3Civil: compiled.civil.z3Civil,
    worldState,
    ambience,
    navGraph: play.navGraph,
    climateOrder: WORLD_CLIMATES,
  });
};
