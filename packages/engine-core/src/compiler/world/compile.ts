import { resolveWorldCameraViews } from '../camera/views';
import { WORLD_CLIMATES, type WorldSourceUnit } from '../../project/world/contract';
import { DEFAULT_ASHFOX_SETTINGS, resolveSettings } from '../../settings';
import { compileBiomesAndSplatmap } from './biome';
import { compileBoulevards } from './boulevardStage';
import { compileCaves } from './carve';
import { compileWorldCivilBlocks } from './civilBlocks';
import { compileWorldFeatures } from './compileFeatures';
import type {
  WorldCompiledSettlement,
  WorldProduct,
  WorldStructureRef,
  WorldZ3VoxelBlock,
} from './contract';
import { compileWorldFloraFields } from './flora/product';
import { compileWorldZones } from './encounters';
import { applyTerrainErosion } from './erosion';
import { compileHydrology } from './hydrology';
import { applyPreHydrologySiteEnvelopes, computeFloodFloorGrid } from './hydroSite';
import { buildWorldLandUseMask } from './landUse';
import { compileRoadNetwork } from './layout';
import { generateWorldScatter } from './scatter';
import { generateMacroTerrain } from './macro';
import { compileNavGraph } from './navGraph';
import { hasHighReliefRegion } from './relief';
import {
  compileCivilSettlements,
  finalizeCivilSettlements,
  type VillageTerrainEnv,
} from './village';
import { compileLivingWorldState } from './worldState';
import { TREE_SPECIES_IDS } from './treeCatalog';
import { assertTreePoiClearance, assertWorldTreeImports, importedTreeSpecies } from './treeImports';
import type { WorldTreeCatalog } from './treeVariant';
import { assertWorldNaturalImports } from './naturalImports';
import { failWorldImport } from '../../project/world/parseSpec';
import { attachBridgeKits } from './bridgeKit';
import { attachFortKits, kitLookup } from './kitStamp';
import { serializeWorldCatalogs, type WorldCompileInputs } from './compileCatalogs';
import { resolveWorldWaterBodies } from './waterLook';

const buildHeightfield = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  hydro: ReturnType<typeof compileHydrology>,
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
  hydro: ReturnType<typeof compileHydrology>,
  sediment: Float32Array,
  feat: Pick<
    ReturnType<typeof compileWorldFeatures>,
    'settlements' | 'roads' | 'caves' | 'cavePortalMask' | 'pois'
  >,
  roadMask: Float32Array,
  trees: WorldTreeCatalog,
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
  );
  return { bio, landUse, scatters };
};

const compileWorldPlayLayer = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  hydro: ReturnType<typeof compileHydrology>,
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
  hydro: ReturnType<typeof compileHydrology>,
  floodFloor: Float32Array,
  lockedPads: Uint8Array,
): {
  env: VillageTerrainEnv;
  roadMask: Float32Array;
  roadSurface: Uint8Array;
} => {
  const { gridSize, cellSize, heights } = macro;
  const roadMask = new Float32Array(gridSize * gridSize);
  const roadSurface = new Uint8Array(gridSize * gridSize);
  const env: VillageTerrainEnv = {
    heights,
    baseHeights: Float32Array.from(heights),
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
  hydro: ReturnType<typeof compileHydrology>,
  floodFloor: Float32Array,
  lockedPads: Uint8Array,
  inputs: WorldCompileInputs,
) => {
  const { gridSize, cellSize, heights } = macro;
  const terrain = createVillageEnv(source, macro, hydro, floodFloor, lockedPads);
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
  const settlements = finalizeCivilSettlements(
    villages.settlements,
    villages.planned,
    { ...env, cavePortalMask: cavePass.cavePortalMask },
    roadNet.roads,
    villageAssetOptions(inputs),
  );
  const { boulevards, streetwalls } = compileBoulevards(source, env, villages.planned, inputs);
  return {
    ...terrain,
    settlements: [...settlements, ...streetwalls],
    roadNet,
    cavePass,
    boulevards,
    baseHeights: env.baseHeights,
  };
};

const runHydrologyStage = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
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

const compileLayoutCivilBlocks = (
  source: WorldSourceUnit,
  inputs: WorldCompileInputs,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: ReturnType<typeof runHydrologyStage>['hydro'],
  pass: ReturnType<typeof compileSettlementAndRoadPass>,
  feat: ReturnType<typeof compileWorldFeatures>,
) =>
  compileWorldCivilBlocks({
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
  source: WorldSourceUnit,
  hydro: ReturnType<typeof compileHydrology>,
  floodFloor: Float32Array,
  pass: ReturnType<typeof compileSettlementAndRoadPass>,
  inputs: WorldCompileInputs,
) => {
  const { gridSize, cellSize, heights, size, lockedPads } = pass.env;
  const features = compileWorldFeatures(source, heights, gridSize, size, cellSize, hydro, {
    settlements: pass.settlements,
    roadNet: pass.roadNet,
    lockedPads,
    roadMask: pass.roadMask,
    floodFloor,
    caves: pass.cavePass.caves,
    cavePortalMask: pass.cavePass.cavePortalMask,
  });
  const feat = {
    ...features,
    settlements: attachFortKits(features.settlements, worldKitLookup(inputs)),
  };
  assertTreePoiClearance(
    source,
    feat.pois,
    feat.settlements,
    feat.roads,
    { ...pass.env, chunkSize: source.terrain.chunkSize },
    inputs.file,
  );
  return feat;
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
  const feat = compileLayoutFeatures(source, hydro, floodFloor, pass, inputs);
  const bioScatter = compileBiomesAndScatter(
    source,
    macro,
    hydro,
    sediment,
    feat,
    pass.roadMask,
    inputs.trees ?? {},
  );
  const civil = compileLayoutCivilBlocks(source, inputs, macro, hydro, pass, feat);
  return {
    settlements: feat.settlements,
    boulevards: pass.boulevards,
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

const compileWorldLivingState = (
  look: WorldCompileInputs['look'],
  ambient: WorldCompileInputs['ambient'],
  compiled: ReturnType<typeof compileTerrainLayout>,
  play: ReturnType<typeof compileWorldPlayLayer>,
  structures: Record<string, WorldStructureRef> | undefined,
) =>
  compileLivingWorldState(
    look,
    ambient,
    {
      heightfield: play.heightfield,
      settlements: compiled.settlements,
      bridges: compiled.feat.bridges,
      civilBlocks: compiled.civil.civilBlocks,
    },
    compiled.feat.pois,
    compiled.feat.landmarks,
    compiled.scatters,
    compiled.feat.caves,
    structures,
  );

/** Compiles a parsed `WorldSourceUnit` into a deterministic 1m-quantized voxel `WorldProduct`. */
export const compileWorld = (source: WorldSourceUnit, inputs: WorldCompileInputs): WorldProduct => {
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
  return {
    kind: 'world',
    id: source.id,
    source,
    look: inputs.look,
    cameraViews,
    water: resolveWorldWaterBodies(
      source,
      { heightfield: play.heightfield, ...hydro, ...feat, settlements },
      inputs.water,
    ),
    ...catalogs,
    ...compileWorldFloraFields(inputs.floraSprites),
    heightfield: play.heightfield,
    landUse: compiled.landUse,
    lakes: compiled.hydro.lakes,
    rivers: compiled.hydro.rivers,
    waterfalls: compiled.feat.waterfalls,
    crossings: compiled.feat.crossings,
    bridges: attachBridgeKits(compiled.feat.bridges, play.heightfield, worldKitLookup(inputs)),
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
    worldState: compileWorldLivingState(inputs.look, inputs.ambient, compiled, play, structures),
    navGraph: play.navGraph,
    climateOrder: WORLD_CLIMATES,
  };
};
