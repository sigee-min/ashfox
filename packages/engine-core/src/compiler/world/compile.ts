import { WORLD_CLIMATES, type WorldSourceUnit } from '../../project/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../settings';
import { compileBiomesAndSplatmap } from './biome';
import { compileCaves } from './carve';
import { compileWorldCivilBlocks } from './civilBlocks';
import { compileWorldFeatures } from './compileFeatures';
import type {
  WorldCompiledSettlement,
  WorldProduct,
  WorldStructureCatalog,
  WorldStructureRef,
  WorldZ3VoxelBlock,
} from './contract';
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
import { planBoulevard, type BoulevardSection } from './village/boulevard/plan';
import type { PlannedVillage } from './village/contract';
import { buildVillageFootprintMask } from './village/padSeal';
import { stampBoulevardPaving } from './village/boulevardPaving';
import { compileLivingWorldState } from './worldState';
import { TREE_SPECIES_IDS } from './treeCatalog';
import { assertWorldTreeImports } from './treeImports';
import type { WorldTreeCatalog } from './treeVariant';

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
    'settlements' | 'roads' | 'caves' | 'cavePortalMask'
  >,
  roadMask: Float32Array,
  trees: WorldTreeCatalog,
) => {
  const { settlements, roads, caves, cavePortalMask } = feat;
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
  );
  const boulevards = compileBoulevards(source, env, villages.planned);
  return {
    ...terrain,
    settlements,
    roadNet,
    cavePass,
    boulevards,
    baseHeights: env.baseHeights,
  };
};

const buildWorldBuildingsMask = (
  planned: ReadonlyMap<string, PlannedVillage>,
  env: VillageTerrainEnv,
): Uint8Array => {
  const mask = new Uint8Array(env.gridSize * env.gridSize);
  for (const village of planned.values()) {
    const vMask = buildVillageFootprintMask(village, env);
    for (let i = 0; i < mask.length; i += 1) {
      if (vMask[i]) mask[i] = 1;
    }
  }
  return mask;
};

const compileBoulevards = (
  source: WorldSourceUnit,
  env: VillageTerrainEnv,
  planned: ReadonlyMap<string, PlannedVillage>,
): readonly BoulevardSection[] => {
  if (source.boulevards.length === 0) return [];
  const buildingsMask = buildWorldBuildingsMask(planned, env);
  return source.boulevards.map((spec, idx) => {
    const section = planBoulevard(spec, env, source.terrain.seed + idx);
    stampBoulevardPaving(section, env, buildingsMask);
    return section;
  });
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

const compileTerrainLayout = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  sediment: Float32Array,
  inputs: WorldCompileInputs,
  highRelief: boolean,
) => {
  const { gridSize, cellSize, heights } = macro;
  const { size } = source.terrain;
  const { hydro, floodFloor } = runHydrologyStage(source, macro, highRelief);
  const lockedPads = new Uint8Array(gridSize * gridSize);
  const pass = compileSettlementAndRoadPass(source, macro, hydro, floodFloor, lockedPads, inputs);
  const feat = compileWorldFeatures(source, heights, gridSize, size, cellSize, hydro, {
    settlements: pass.settlements,
    roadNet: pass.roadNet,
    lockedPads,
    roadMask: pass.roadMask,
    floodFloor,
    caves: pass.cavePass.caves,
    cavePortalMask: pass.cavePass.cavePortalMask,
  });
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

const serializeWorldStructures = (
  catalog: WorldStructureCatalog,
): Record<string, WorldStructureRef> | undefined => {
  if (catalog.size === 0) return undefined;
  const out: Record<string, WorldStructureRef> = {};
  for (const key of [...catalog.keys()].sort()) {
    const ref = catalog.get(key)!;
    out[ref.id] = ref;
  }
  return out;
};

/** Imported structure and tree catalogs as product fields (each omitted when empty). */
const serializeWorldCatalogs = (inputs: WorldCompileInputs) => {
  const structures = serializeWorldStructures(inputs.structures);
  const trees = inputs.trees && Object.keys(inputs.trees).length > 0 ? inputs.trees : undefined;
  return {
    structures,
    catalogs: { ...(structures ? { structures } : {}), ...(trees ? { trees } : {}) },
  };
};

interface WorldCompileInputs {
  readonly structures: WorldStructureCatalog;
  /** Compiled `role = tree` species imports; world tree stamping places nothing else. */
  readonly trees?: WorldTreeCatalog;
  readonly file: string;
  readonly settings?: AshfoxSettingsOverride;
}

const compileGroundLayer = (source: WorldSourceUnit, inputs: WorldCompileInputs) => {
  assertWorldTreeImports(source, inputs.trees ?? {}, inputs.file);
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
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  compiled: ReturnType<typeof compileTerrainLayout>,
  play: ReturnType<typeof compileWorldPlayLayer>,
  structures: Record<string, WorldStructureRef> | undefined,
) =>
  compileLivingWorldState(
    source,
    macro.climates,
    compiled.settlements,
    compiled.feat.pois,
    compiled.feat.landmarks,
    compiled.feat.caves,
    structures,
    {
      heightfield: play.heightfield,
      settlements: compiled.settlements,
      bridges: compiled.feat.bridges,
      civilBlocks: compiled.civil.civilBlocks,
    },
  );

/** Compiles a parsed `WorldSourceUnit` into a deterministic 1m-quantized voxel `WorldProduct`. */
export const compileWorld = (
  source: WorldSourceUnit,
  inputs: WorldCompileInputs = {
    structures: new Map(),
    file: `${source.id}.ashfox`,
  },
): WorldProduct => {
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
  return {
    kind: 'world',
    id: source.id,
    source,
    ...catalogs,
    heightfield: play.heightfield,
    landUse: compiled.landUse,
    lakes: compiled.hydro.lakes,
    rivers: compiled.hydro.rivers,
    waterfalls: compiled.feat.waterfalls,
    crossings: compiled.feat.crossings,
    bridges: compiled.feat.bridges,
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
    worldState: compileWorldLivingState(source, macro, compiled, play, structures),
    navGraph: play.navGraph,
    climateOrder: WORLD_CLIMATES,
  };
};
