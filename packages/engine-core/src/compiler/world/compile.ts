import { deepFreeze } from '../../immutable';
import { worldBlockHash } from '../../math/blockHash';
import { streetZone } from '../../../../library/sdk/language/world';
import type {
  WorldBoulevardSpec,
  WorldStreetwallSpec,
} from '../../project/world/boulevard/contract';
import type { WorldTowerStackSpec } from '../../project/world/contract';
import { failWorldLayout } from '../../project/world/parseSpec';
import {
  type BoulevardDressing,
  furnishSection,
  planBoulevard,
  planStreetwall,
  type StreetwallLot,
  type StreetwallModules,
  streetwallSettlementName,
} from './village/boulevard';
import { sampleBoulevardGradeY } from './village/contract';
import {
  createStreetTreeObstacleIndex,
  indexPoiObstacles,
  isStreetTreeAsset,
} from './village/clearance';
import { reserveMeasuredSite, siteItems } from './village/dressing';
import { buildBuildingMask } from './village/groundworks';
import { stampBoulevardPaving } from './village/lanes';
import {
  assertTowerHeight,
  doorThresholdOf,
  type PlannedVillage,
  resolveTowerStack,
} from './village/contract';
import { markStreetTreeGrateCell, streetTreeSiteViolation } from './village/dressing';
import { placementBounds, placementCenter } from './footprint';
import type { CompiledModel } from '../../model/compiled';
import type { FloraCellId } from '../../project/directory/worldFlora';
import type { WorldClimate, WorldSourceUnit } from '../../project/world/contract';
import { failWorldBounds, failWorldImport } from '../../project/world/parseSpec';
import { type AshfoxSettingsOverride, resolveSettings } from '../../settings';
import type { AssetProfile } from '../assets/contract';
import { resolveWorldCameraViews, type WorldViewContext } from '../camera/views';
import type { SpriteProduct } from '../sprite/contract';
import { describeBlockState } from '../structure/tiles/blocks';
import type { ResolvedWorldAmbience } from './ambientDesign';
import type { ResolvedWorldAmbient } from './ambientDesign';
import { compileBiomesAndSplatmap, quantizeVoxelHeights } from './biome';
import { validateTerrain } from './biome';
import { gradeBridgeApproaches } from './bridges';
import { attachBridgeKits, checkBridgeDimensions, cutBridgeBanks } from './bridges';
import { compileWorldCivilBlocks } from './civilBlocks';
import type {
  BoulevardLayout,
  BoulevardSection,
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledPlacement,
  WorldCompiledPoi,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldProduct,
  WorldRiver,
  WorldScatterInstance,
  WorldStructureCatalog,
  WorldStructureRef,
  WorldWaterfall,
} from './contract';
import { detectRoadCrossings } from './roads';
import { compileWorldZones, softenZonePatrolTerrains } from './navGraph';
import { applyTerrainErosion, computeHorizonSkylight } from './erosion';
import { facadeTrim } from './biome';
import { compileWorldFloraFields } from './flora';
import {
  applyPreHydrologySiteEnvelopes,
  compileHydrology,
  computeFloodFloorGrid,
  detectWaterfalls,
  type ResolvedWorldWaterLibrary,
  resolveWorldWaterBodies,
  type WorldHydrologyResult,
} from './hydrology';
import { attachFortKits } from './civilBlocks';
import { kitLookup } from './footprint';
import { compileLandmarks } from './navGraph';
import { buildWorldLandUseMask } from './walkability';
import { compileRoadNetwork, hasRoadNetwork } from './roads';
import type { WorldNaturalCatalog } from './flora';
import { assertWorldNaturalImports } from './flora';
import { compileNavGraph } from './navGraph';
import { PlacementResolver } from './placement';
import { addStructures, placementViolations } from './placement';
import { compileExplicitBridges, compileExplicitPois, reserveExplicitPois } from './navGraph';
import { ZERO_SPAN } from './contract';
import { generateWorldScatter } from './scatter';
import { resolveWindowStyle } from './biome';
import type { SettlementTheme, WindowStyle } from './contract';
import type { WorldTimeStage } from '../../../../../packages/library/sdk/spec/worldManifest';
import { measureSilhouette } from './biome';
import {
  attachRoadSurfacesToCaves,
  compileSubterraneanCaves,
  enforceCaveOverburden,
} from './subterranean';
import { applyProtectedCragFracture, generateMacroTerrain, hasHighReliefRegion } from './terrain';
import { assertWorldTreeImports, importedTreeSpecies } from './flora';
import { assertTreePoiClearance } from './village/dressing';
import type { WorldTreeCatalog } from './flora';
import { buildCaveTunnelShortcuts, isInsideTunnelOverburden } from './roads';
import {
  compileCivilSettlements,
  finalizeCivilSettlements,
  finalizeVillageColumns,
  prepareVillageSurfaces,
  sealAndMeasureRoads,
  type VillageTerrainEnv,
} from './village';
import type { FixtureCatalog } from './contract';
import { placementFixtures } from './village/fixtures';
import type { ShoreMasks } from './village/lanes';
import { stackedPlacements } from './village/contract';
import type { WorldWalkContext } from './walkability';
import { collectStructureLighting, compileLivingWorldState } from './livingState';

const settlementWindows = (
  settlements: readonly WorldCompiledSettlement[],
  stage: WorldTimeStage,
) => {
  const styles = new Map<SettlementTheme['windowStyle'], WindowStyle>();
  return settlements.map((s) => {
    if (!s.theme) return s;
    const design = s.theme.windowStyle;
    const windowStyle = styles.get(design) ?? resolveWindowStyle(design, stage);
    styles.set(design, windowStyle);
    return { ...s, windowStyle };
  });
};

const runHydrologyStage = (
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
  if (!source.settlements.length && !source.boulevards.length && !hasRoadNetwork(source)) {
    return { hydro };
  }
  return {
    hydro,
    floodFloor: computeFloodFloorGrid(
      heights,
      hydro.waterLevel,
      hydro.riverMask,
      seaLevel,
      gridSize,
      cellSize,
    ),
  };
};

const serializeWorldStructures = (
  catalog: WorldStructureCatalog,
  placed: ReadonlySet<string>,
): Record<string, WorldStructureRef> | undefined => {
  if (catalog.size === 0) return undefined;
  const out: Record<string, WorldStructureRef> = Object.create(null);
  for (const key of [...catalog.keys()].sort()) {
    const ref = catalog.get(key)!;
    if (out[ref.id]) continue;
    const { grid } = ref;
    if (!grid || !placed.has(ref.id)) {
      out[ref.id] = ref;
      continue;
    }
    const descriptors = ref.blockDescriptors ?? grid.states.map(describeBlockState);
    out[ref.id] = {
      ...ref,
      blockDescriptors: descriptors,
      facadeTrim: facadeTrim(grid, descriptors),
      distantProxy: measureSilhouette(grid, descriptors),
    };
  }
  return out;
};

/** Serialize layout catalogs once for placement and the final world product. */
const serializeLayoutCatalogs = (
  inputs: WorldCompileInputs,
  settlements: readonly WorldCompiledSettlement[],
) => {
  const placed = new Set(
    settlements.flatMap((s) => stackedPlacements(s.placements).map((p) => p.structure)),
  );
  const structures = serializeWorldStructures(inputs.structures, placed);
  const trees = inputs.trees && Object.keys(inputs.trees).length > 0 ? inputs.trees : undefined;
  const naturalProps =
    inputs.naturalProps && Object.keys(inputs.naturalProps).length > 0
      ? inputs.naturalProps
      : undefined;
  return {
    structures: structures ?? {},
    catalogs: {
      growth: inputs.ambient.growth,
      surfaces: inputs.surfaces,
      ...(structures ? { structures } : {}),
      ...(trees ? { trees } : {}),
      ...(naturalProps ? { naturalProps } : {}),
    },
  };
};

export interface WorldCompileInputs extends WorldViewContext {
  readonly civilProfiles: import('./biome').CivilProfiles;
  readonly stampKits: import('./contract').StampKits;
  readonly structures: WorldStructureCatalog;
  /** Compiled tree-tagged species imports; world tree stamping places nothing else. */
  readonly trees?: WorldTreeCatalog;
  /** Compiled prop-tagged natural family imports (boulders, fallen logs, shrubs/hedges). */
  readonly naturalProps?: WorldNaturalCatalog;
  /** Pre-compiled directory `.ashfox` prop models available to the world without reparsing. */
  readonly profiles?: ReadonlyMap<string, AssetProfile>;
  readonly models?: ReadonlyMap<string, CompiledModel>;
  /** Generated dressing requests geometry before trying its first placement. */
  readonly implicitModels?: ReadonlyMap<string, () => CompiledModel | undefined>;
  readonly floraSprites?: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly settings?: AshfoxSettingsOverride;
  /** Resolved `std/core/vfx/ambient` presets and attachment rules (`resolveWorldAmbient`). */
  readonly ambient: ResolvedWorldAmbient;
  /** Resolved `std/core/water/presets` presets and derivation rules (`resolveWorldWaterModule`). */
  readonly water: ResolvedWorldWaterLibrary;
  /** Resolved `std/core/ambience/presets` presets and attach rules (`resolveWorldAmbience`). */
  readonly surfaces: readonly import('../surface/surfaces').WorldSurface[];
  readonly ambience: ResolvedWorldAmbience;
}

const compileRoadFeatures = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: ReturnType<typeof compileHydrology>,
  layout: WorldFeaturesLayout,
  caves: readonly WorldCompiledCave[],
) => {
  const { rejectBridge, roadNet, roadMask, roadSurface, lockedPads, floodFloor } = layout;
  const tunnels = buildCaveTunnelShortcuts(caves);
  const waterfalls = detectWaterfalls(hydro.rivers, caves, hydro.waterLevel, gridSize, size);
  const bridges = compileExplicitBridges(
    source,
    heights,
    roadNet.roads,
    gridSize,
    roadNet.bridgePlans,
    floodFloor,
    hydro.waterLevel,
    hydro.riverMask,
  );
  for (const bridge of bridges) checkBridgeDimensions(bridge, rejectBridge);
  const roads = gradeBridgeApproaches(roadNet.roads, bridges, roadNet.approaches, {
    heights,
    waterLevel: hydro.waterLevel,
    seaLevel: source.terrain.seaLevel,
    roadMask,
    roadSurface,
    gridSize,
    size,
    riverMask: hydro.riverMask,
    lockedPads,
    floodFloor,
    tunnelSkip: (x, z) => isInsideTunnelOverburden(tunnels, x, z),
  });
  const crossings = detectRoadCrossings(roads, bridges, {
    heights,
    waterLevel: hydro.waterLevel,
    riverMask: hydro.riverMask,
    seaLevel: source.terrain.seaLevel,
    gridSize,
    size,
    cellSize,
    rivers: hydro.rivers,
    lakes: hydro.lakes,
    caves,
  });
  return { waterfalls, bridges, roads, crossings };
};

const prepareTerrainForQuantize = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: ReturnType<typeof compileHydrology>,
  settlements: readonly WorldCompiledSettlement[],
  lockedPads: Uint8Array,
  roadMask: Float32Array,
  { caves, cavePortalMask }: ReturnType<typeof compileSubterraneanCaves>,
) => {
  applyProtectedCragFracture(
    heights,
    gridSize,
    cellSize,
    source.terrain.seed,
    source.terrain.seaLevel,
    source.zones ?? [],
    hydro,
    { settlements, lockedPads, roadMask },
  );
  softenZonePatrolTerrains(
    source.zones ?? [],
    heights,
    hydro.waterLevel,
    source.terrain.seaLevel,
    lockedPads,
    roadMask,
    gridSize,
    size,
  );
  quantizeVoxelHeights(heights);
  return { caves: enforceCaveOverburden(caves, heights, gridSize, size), cavePortalMask };
};

const finalizeCompiledSettlements = (
  layout: {
    readonly settlements: readonly WorldCompiledSettlement[];
    readonly floodFloor?: Float32Array;
  },
  heights: Float32Array,
  hydro: ReturnType<typeof compileHydrology>,
  source: WorldSourceUnit,
  gridSize: number,
  size: number,
  cellSize: number,
  roadFeat: {
    readonly roads: ReturnType<typeof compileRoadFeatures>['roads'];
    readonly bridges: ReturnType<typeof compileRoadFeatures>['bridges'];
  },
  caves: readonly WorldCompiledCave[],
) => {
  const roads = sealAndMeasureRoads(
    layout.settlements,
    {
      heights,
      baseHeights: heights,
      riverMask: hydro.riverMask,
      waterLevel: hydro.waterLevel,
      ...(layout.floodFloor ? { floodFloor: layout.floodFloor } : {}),
      gridSize,
      size,
      cellSize,
      seaLevel: source.terrain.seaLevel,
      caves,
    },
    roadFeat.roads,
    roadFeat.bridges,
  );
  const settlements = finalizeVillageColumns(
    layout.settlements,
    heights,
    gridSize,
    size,
    source.terrain.chunkSize,
  );
  return { settlements, roads };
};

/** Finalizes caves, voxel terrain quantization, roads/bridges/crossings, POIs, and landmarks. */
type WorldFeaturesLayout = {
  readonly rejectBridge: (name: string, expected: string) => never;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly roadNet: ReturnType<typeof compileRoadNetwork>;
  readonly roadSurface: Uint8Array;
  readonly lockedPads: Uint8Array;
  readonly roadMask: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly cavePass: ReturnType<typeof compileSubterraneanCaves>;
};

const compileWorldFeatures = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: ReturnType<typeof compileHydrology>,
  layout: WorldFeaturesLayout,
) => {
  const { caves, cavePortalMask } = prepareTerrainForQuantize(
    source,
    heights,
    gridSize,
    size,
    cellSize,
    hydro,
    layout.settlements,
    layout.lockedPads,
    layout.roadMask,
    layout.cavePass,
  );
  const roadFeat = compileRoadFeatures(
    source,
    heights,
    gridSize,
    size,
    cellSize,
    hydro,
    layout,
    caves,
  );
  const dressedCaves = attachRoadSurfacesToCaves(caves, roadFeat.roads);
  const finished = finalizeCompiledSettlements(
    layout,
    heights,
    hydro,
    source,
    gridSize,
    size,
    cellSize,
    roadFeat,
    dressedCaves,
  );
  return {
    caves: dressedCaves,
    cavePortalMask,
    skylight: computeHorizonSkylight(heights, gridSize, cellSize),
    bridges: roadFeat.bridges,
    waterfalls: roadFeat.waterfalls,
    crossings: roadFeat.crossings,
    ...finished,

    landmarks: compileLandmarks(source, heights, gridSize, size),
  };
};
interface WorldLivingLayout extends Pick<WorldProduct, 'fixtures'> {
  readonly settlements: WorldWalkContext['settlements'];
  readonly boulevards: readonly BoulevardSection[];
  readonly feat: {
    readonly bridges: WorldWalkContext['bridges'];
    readonly pois: readonly WorldCompiledPoi[];
    readonly landmarks: readonly WorldCompiledLandmark[];
    readonly waterfalls: readonly WorldWaterfall[];
    readonly caves: readonly WorldCompiledCave[];
  };
  readonly civil: {
    readonly civilBlocks: WorldWalkContext['civilBlocks'];
  };
  readonly scatters: readonly WorldScatterInstance[];
  readonly hydro: ShoreMasks & {
    readonly rivers: readonly WorldRiver[];
  };
}

interface WorldLivingPlayLayer {
  readonly presentClimates: ReadonlySet<WorldClimate>;
  readonly heightfield: WorldWalkContext['heightfield'];
}

/** Compiles world living state and declarative ambience from compiled world layout layers. */
const compileWorldLivingState = (
  {
    look,
    ambient,
    ambience,
    civilProfiles,
  }: Pick<WorldCompileInputs, 'look' | 'ambient' | 'ambience' | 'civilProfiles'>,
  { fixtures, settlements, boulevards, feat, civil, scatters, hydro }: WorldLivingLayout,
  { heightfield, presentClimates }: WorldLivingPlayLayer,
  structures: Readonly<Record<string, WorldStructureRef>> | undefined,
): ReturnType<typeof compileLivingWorldState> =>
  compileLivingWorldState(
    look,
    ambient,
    ambience,
    {
      fixtures,
      heightfield,
      settlements,
      bridges: feat.bridges,
      civilBlocks: civil.civilBlocks,
    },
    feat.pois,
    feat.landmarks,
    scatters,
    {
      presentClimates,
      themes: civilProfiles.themes,
      rivers: hydro.rivers,
      waterfalls: feat.waterfalls,
      shoreMasks: hydro,
      boulevards,
      steadyLights: boulevards.length > 0 && civilProfiles.themes.boulevard.features.steady_lights,
    },
    feat.caves,
    collectStructureLighting(settlements, structures),
  );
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
  const civil = { ...planned, civilBlocks: resolver.addCivil(planned.civilBlocks).civilBlocks };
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
  const { hydro, ...protection } = runHydrologyStage(source, macro, highRelief);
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
  const living = compileWorldLivingState(inputs, compiled, play, catalogs.structures);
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

const compileBoulevards = (
  source: WorldSourceUnit,
  env: VillageTerrainEnv,
  planned: ReadonlyMap<string, PlannedVillage>,
  inputs: Pick<WorldCompileInputs, 'structures' | 'file' | 'civilProfiles'>,
): {
  readonly boulevards: readonly BoulevardLayout[];
  readonly streetwalls: readonly WorldCompiledSettlement[];
} => {
  if (source.boulevards.length === 0) return { boulevards: [], streetwalls: [] };
  const buildingsMask = buildBuildingMask(planned.values(), env);
  const boulevards = source.boulevards.map((spec) => {
    const section = planBoulevard(spec, env, inputs.civilProfiles.themes.boulevard);
    stampBoulevardPaving(section, env, buildingsMask);
    return section;
  });
  const streetwalls = compileStreetwalls(source.boulevards, boulevards, {
    env,
    theme: inputs.civilProfiles.themes.boulevard,
    structures: inputs.structures,
    seed: source.terrain.seed,
    file: inputs.file,
  });
  return { boulevards, streetwalls };
};

type StreetEnvironment = VillageTerrainEnv &
  Pick<WorldCompileInputs['ambient'], 'fixtures' | 'kits' | 'growth'>;

const streetRequest = (
  { kits, theme }: BoulevardDressing,
  spec: WorldSourceUnit['boulevards'][number],
  file: string,
) =>
  siteItems(kits, theme.dressing, streetZone, ['boulevard', theme.tag], spec.from, {
    measured: true,
  }).find((r) => r.at === 'grove' && r.role === 'pit') ??
  failWorldLayout(file, spec.span, 'a street tree request', spec.name);

/** All fixtures are fixed before any crown is tested, including on adjacent runs. */
const furnishBoulevards = (
  sections: readonly BoulevardLayout[],
  source: WorldSourceUnit,
  env: StreetEnvironment,
  resolver: PlacementResolver,
  inputs: WorldCompileInputs,
  layout: {
    pois: readonly WorldCompiledPoi[];
    settlements: readonly WorldCompiledSettlement[];
    roads: readonly WorldCompiledRoad[];
  },
) => {
  if (!sections.length) return { boulevards: [], pois: layout.pois };
  const { fixtures, kits, growth } = env;
  const { file } = inputs;
  const dressing = { fixtures, kits, theme: inputs.civilProfiles.themes.boulevard };
  const seed = source.terrain.seed;
  const planned = sections.map((section, i) =>
    furnishSection(section, source.boulevards[i]!, resolver, seed + i, file, dressing),
  );
  const pois = [
    ...layout.pois,
    ...planned.flatMap((section) => section.furnitureSlots.map((slot) => slot.prop)),
  ];
  const poiViolation = indexPoiObstacles(pois, fixtures, growth);
  const planted = createStreetTreeObstacleIndex(fixtures, growth);
  const site = { ...layout, fixtures, growth, terrain: env, poiViolation };
  const boulevards = planned.map((section, i) => {
    const item = streetRequest(dressing, source.boulevards[i]!, file);
    const { asset } = item;
    const variants = inputs.trees?.[asset];
    const used: (readonly [number, number])[] = [];
    const treePits = section.treePits.map((pit) => {
      const { position } = pit;
      const [x, groundY, z] = position;
      const at = [x, z] as const;
      const skip = (skipped: string) => ({ ...pit, skipped });
      if (!variants?.length || !isStreetTreeAsset(growth, asset))
        return skip('street species unavailable');
      const block = section.crossings.filter((c) => c.station < pit.station).length;
      const treeDesign = variants[worldBlockHash(i, 0, block, seed) % variants.length]!.design;
      const tree = {
        name: section.name + '/' + pit.id,
        asset,
        position,
        facingDeg: 0,
        scale: 1,
        treeDesign,
      };
      const hit = streetTreeSiteViolation(at, { ...site, groundY });
      if (hit) return skip(hit);
      if (planted.hits(tree)) return skip('neighbouring tree crown');
      const reason = reserveMeasuredSite(item, used, tree, resolver, fixtures);
      if (reason) return skip(reason);
      planted.add(tree);
      pois.push(tree);
      markStreetTreeGrateCell(env, at);
      return { ...pit, tree };
    });
    return deepFreeze({ ...section, treePits });
  });
  return { boulevards, pois };
};
const AXIS_EPS = 1e-9;

const moduleRef = (
  name: string,
  structures: WorldStructureCatalog,
  spec: WorldStreetwallSpec,
  file: string,
): WorldStructureRef =>
  structures.get(name) ??
  failWorldImport(file, spec.span, 'resolved streetwall module import', name, [
    ...structures.keys(),
  ]);

const resolveModules = (
  spec: WorldStreetwallSpec,
  structures: WorldStructureCatalog,
  file: string,
): StreetwallModules => {
  const podiums = spec.podiums.map((n) => moduleRef(n, structures, spec, file));
  const shaft = moduleRef(spec.variants[0]!, structures, spec, file);
  const podiumWidths = podiums.map((p) => p.size[0]);
  if (new Set(podiumWidths).size !== podiumWidths.length || podiums.length > 2) {
    failWorldLayout(
      file,
      spec.span,
      'one or two streetwall podiums of distinct width',
      `${podiumWidths}`,
    );
  }
  return { podiumWidths, shaftWidth: shaft.size[0], depth: podiums[0]!.size[2] };
};

const assertAxisAligned = (section: BoulevardLayout, spec: WorldStreetwallSpec, file: string) => {
  const [ax, az] = section.axis;
  if (Math.abs(Math.abs(ax) - 1) < AXIS_EPS || Math.abs(Math.abs(az) - 1) < AXIS_EPS) return;
  failWorldLayout(
    file,
    spec.span,
    'axis-aligned boulevard for a streetwall',
    `axis (${ax}, ${az})`,
  );
};

/** Seats the lot pad: terrain under the podium footprint is set to its base elevation. */
const sealLotPad = (env: VillageTerrainEnv, placement: WorldCompiledPlacement): void => {
  const b = placementBounds(placement);
  const half = env.size * 0.5;
  const maxC = env.gridSize - 1;
  const cell = (w: number) => Math.max(0, Math.min(maxC, Math.round((w + half) / env.cellSize)));
  for (let gz = cell(b.minZ); gz <= cell(b.maxZ); gz += 1) {
    for (let gx = cell(b.minX); gx <= cell(b.maxX); gx += 1) {
      env.heights[gz * env.gridSize + gx] = placement.position[1];
      env.lockedPads[gz * env.gridSize + gx] = 1;
    }
  }
};

const placeLot = (
  ctx: {
    env: VillageTerrainEnv;
    section: BoulevardLayout;
    spec: WorldStreetwallSpec;
    settlement: string;
    file: string;
  },
  lot: StreetwallLot,
  structures: WorldStructureCatalog,
): WorldCompiledPlacement => {
  const { section, spec, file } = ctx;
  const podium = moduleRef(spec.podiums[lot.podium]!, structures, spec, file);
  const tower: WorldTowerStackSpec = {
    shaft: spec.variants[lot.variant]!,
    floors: lot.floors,
    crown: spec.crown,
    anchor: lot.anchor,
    span: spec.span,
  };
  const stack = resolveTowerStack(tower, podium, structures, file);
  const mid = (lot.station[0] + lot.station[1]) / 2;
  const curb = section.sidewalks[lot.side === 'left' ? 0 : 1].curbHeightM;
  const y = Math.round(sampleBoulevardGradeY(section.gradeProfile, mid) + curb);
  const [x, z] = placementCenter(
    ctx.env,
    lot.center,
    [podium.size[0], podium.size[2]],
    lot.facingDeg,
  );
  assertTowerHeight(y, stack.totalHeight, spec.span, file);
  return {
    settlement: ctx.settlement,
    structure: podium.id,
    alias: `${ctx.settlement}/${lot.side}_${lot.index + 1}`,
    position: [x, y, z],
    facingDeg: lot.facingDeg,
    footprint: [podium.size[0], podium.size[2]],
    doorThreshold: doorThresholdOf(
      [x, z],
      lot.facingDeg,
      [podium.size[0], podium.size[2]],
      1.5,
      podium,
    ),
    padElevation: y,
    maxClearanceDelta: 0,
    stack: { levels: stack.levels, frame: stack.frame },
  };
};

const compileStreetwall = (
  spec: WorldBoulevardSpec & { readonly streetwall: WorldStreetwallSpec },
  section: BoulevardLayout,
  ctx: {
    theme: SettlementTheme;
    env: VillageTerrainEnv;
    structures: WorldStructureCatalog;
    seed: number;
    file: string;
  },
): WorldCompiledSettlement => {
  const wall = spec.streetwall;
  assertAxisAligned(section, wall, ctx.file);
  const modules = resolveModules(wall, ctx.structures, ctx.file);
  const plan = planStreetwall(section, wall, modules, ctx.seed);
  const settlement = streetwallSettlementName(spec.name);
  const lotCtx = { env: ctx.env, section, spec: wall, settlement, file: ctx.file };
  const placements = plan.lots.map((lot) => placeLot(lotCtx, lot, ctx.structures));
  for (const p of placements) sealLotPad(ctx.env, p);
  const at: readonly [number, number] = [
    (section.from[0] + section.to[0]) / 2,
    (section.from[1] + section.to[1]) / 2,
  ];
  return {
    name: settlement,
    at,
    radius: section.length / 2 + section.totalWidth,
    safeZone: 0,
    theme: ctx.theme,
    padElevation: placements[0]?.padElevation ?? sampleBoulevardGradeY(section.gradeProfile, 0),
    placements,
  };
};

/** World hook: one tower-only settlement per boulevard that declares a `streetwall`. */
const compileStreetwalls = (
  boulevards: readonly WorldBoulevardSpec[],
  sections: readonly BoulevardLayout[],
  ctx: {
    theme: SettlementTheme;
    env: VillageTerrainEnv;
    structures: WorldStructureCatalog;
    seed: number;
    file: string;
  },
): readonly WorldCompiledSettlement[] =>
  boulevards.flatMap((spec, idx) =>
    spec.streetwall
      ? [
          {
            boulevardIndex: idx,
            ...compileStreetwall({ ...spec, streetwall: spec.streetwall }, sections[idx]!, {
              ...ctx,
              seed: ctx.seed + idx,
            }),
          },
        ]
      : [],
  );
