import { snapEntryAnchor, verifyFoundationContacts } from './anchorSnap';
import { sampleVoxelColumnElevation } from './noise';
import { assertConsumedWorldOptions, applySiteGrading } from './siteGrade';
import { ZERO_SPAN } from './presetScope';
import { settlementWindows } from './settlementThemes';
import { compileExplicitPois, reserveExplicitPois } from './poi';
import { addStructures, placementViolations } from './placementFacts';
import { PlacementResolver } from './placement';
import { resolveWorldCameraViews } from '../camera/views';
import { validateTerrain } from './biomeProfiles';
import { type WorldSourceUnit } from '../../project/world/contract';
import { resolveSettings } from '../../settings';
import { compileBiomesAndSplatmap } from './biome';
import { furnishBoulevards, compileBoulevards } from './boulevardStage';
import { compileSubterraneanCaves } from './subterranean';
import { effectiveRoadMask } from './corridorClearance';
import { columnGridIndex } from './columnTop';
import { resolveRoadColumnTile, roadSurfaceAt } from './roadSurface';
import { resolveWorldStreetBorders, type StreetSectionRecord } from './pcg/streetSection';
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
import {
  compileCivilSettlements,
  finalizeCivilSettlements,
  prepareVillageSurfaces,
  type VillageTerrainEnv,
} from './village';
import { collectStructureLighting, compileLivingWorldState } from './worldState';
import { assertTreePoiClearance, assertWorldTreeImports, importedTreeSpecies } from './treeImports';
import { assertWorldNaturalImports } from './naturalImports';
import { failWorldBounds, failWorldImport } from '../../project/world/parseSpec';
import { attachBridgeKits, cutBridgeBanks } from './bridgeKit';
import { attachFortKits, kitLookup } from './kitStamp';
import {
  serializeLayoutCatalogs,
  placementFixtures,
  type WorldCompileInputs,
} from './compileCatalogs';

const compileSettlementAndRoadPass = (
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
      sections: {} as Record<number, StreetSectionRecord>,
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
    env.roadTiles,
    env.curbProfile,
  );
  prepareVillageSurfaces(villages.settlements, villages.planned, env, roadNet.roads);
  const gradedCorridors = [...source.roads, ...source.routes].flatMap((spec) => {
    if ((spec.noiseDamp ?? 0) <= 0) return [];
    const road = roadNet.roads.find((r) => r.name === spec.name);
    return road ? [{ spec, road }] : [];
  });
  if (gradedCorridors.length) {
    const graded = applySiteGrading(
      env.baseHeights,
      { gridSize, size: source.terrain.size, cellSize },
      [],
      gradedCorridors,
      {
        isExcluded: (idx) =>
          Boolean(lockedPads[idx]) ||
          env.roadMask[idx]! >= 0.25 ||
          hydro.riverMask[idx]! > 0.25 ||
          hydro.waterLevel[idx]! >= env.baseHeights[idx]! - 0.1 ||
          (cavePass.cavePortalMask[idx] ?? 0) !== 0,
      },
    );
    for (let i = 0; i < graded.touched.length; i += 1) {
      if (graded.touched[i]) heights[i] = graded.heights[i]!;
    }
  }
  const { boulevards, streetwalls } = compileBoulevards(source, env, villages.planned, inputs);
  return {
    env,
    resolved,
    roadMask,
    roadSurface,
    planned: villages.planned,
    settlements: [...villages.settlements, ...streetwalls],
    roadNet,
    cavePass,
    boulevards,
    baseHeights: env.baseHeights,
  };
};

const syncRoadBlockTiles = (
  blocks: readonly import('./contract').WorldZ3VoxelBlock[],
  env: VillageTerrainEnv,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
) => {
  const { roadBindings, roadTiles } = env;
  if (!roadBindings) return blocks;
  const terrain = {
    size,
    gridSize,
    heights: env.heights,
    waterLevel: env.waterLevel,
    seaLevel,
    cellSize,
  };
  return blocks.map((b) => {
    if (b.kind !== 'road_slope' && !(b.kind === 'staircase' && b.shape === 'stair')) return b;
    const idx = columnGridIndex(terrain, b.x + 0.5, b.z + 0.5);
    const code = env.roadSurface[idx]!;
    const roadVal = effectiveRoadMask(env.roadMask, idx, roadSurfaceAt(code).slope.edgeMin);
    const tile = resolveRoadColumnTile(roadBindings, roadVal, code, roadTiles?.[idx]);
    return tile && tile !== b.tile ? { ...b, tile } : b;
  });
};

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
  const reject = (name: string, expected: string): never =>
    failWorldBounds(inputs.file, ZERO_SPAN, expected, name);
  const { stampKits } = inputs;
  const raw = compileWorldFeatures(source, heights, gridSize, size, cellSize, hydro, {
    rejectBridge: reject,
    settlements: pass.settlements,
    roadNet: pass.roadNet,
    lockedPads,
    roadSurface: pass.roadSurface,
    roadTiles: pass.env.roadTiles,
    roadBindings: pass.env.roadBindings,
    roadMask: pass.roadMask,
    ...protection,
    cavePass: pass.cavePass,
  });
  const { structures, catalogs } = serializeLayoutCatalogs(inputs, raw.settlements);
  const resolver = new PlacementResolver(pass.env, { source, ...catalogs });
  const kit = kitLookup(inputs.structures, (alias) =>
    failWorldImport(
      inputs.file,
      ZERO_SPAN,
      `an imported ${alias.split('.')[0]} kit structure exporting the stamped design`,
      `${alias} not imported`,
    ),
  );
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
  const planned = compileWorldCivilBlocks({
    rejectFoundation: reject,
    settlements: layout.settlements,
    structures,
    bridges: layout.bridges,
    roads: layout.roads,
    caves: layout.caves,
    heights: pass.env.heights,
    baseHeights: pass.baseHeights,
    roadMask: pass.roadMask,
    roadSurface: pass.roadSurface,
    roadTiles: pass.env.roadTiles,
    roadBindings: pass.env.roadBindings,
    biomes: bio.biomes,
    biomeProfiles: bio.biomeProfiles,
    riverMask: pass.env.riverMask,
    waterLevel: pass.env.waterLevel,
    seaLevel: source.terrain.seaLevel,
    cavePortalMask: layout.cavePortalMask,
    gridSize: pass.env.gridSize,
    size: source.terrain.size,
    chunkSize: source.terrain.chunkSize,
  });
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
    {
      growth: inputs.ambient.growth,
      available: importedTreeSpecies(inputs.ambient.growth, inputs.trees ?? {}),
      shrubs: Object.keys(inputs.naturalProps ?? {}).some(
        (id) => inputs.ambient.growth.families[id]?.species === 'shrub',
      ),
      file: inputs.file,
    },
    resolver,
  );
  // Single post-producer border pass after all writes and rollback, before chunk clipping.
  resolveWorldStreetBorders(
    {
      size,
      chunkSize: source.terrain.chunkSize,
      chunkQuads: source.terrain.chunkQuads,
      gridSize,
      cellSize,
      seaLevel: source.terrain.seaLevel,
      oceanFloor: source.terrain.oceanFloor,
      heightMin: 0,
      heightMax: 0,
      chunksPerAxis: Math.round(size / source.terrain.chunkSize),
      heights: pass.env.heights,
      normals: bio.normals,
      temperature: macro.temperature,
      moisture: macro.moisture,
      climates: macro.climates,
      biomes: bio.biomes,
      splatmap: bio.splatmap,
      roadMask: pass.roadMask,
      roadSurface: pass.roadSurface,
      roadTiles: pass.env.roadTiles,
      roadBindings: pass.env.roadBindings!,
      riverMask: pass.env.riverMask,
      waterLevel: pass.env.waterLevel,
      cavePortalMask: layout.cavePortalMask,
      skylight: macro.heights,
      biomeProfiles: bio.biomeProfiles,
      climateProfiles: macro.climateProfiles,
      primaryClimate: macro.primaryClimate,
    },
    layout.roads,
    dressed,
    pass.env.roadBindings,
    source.terrain.seed,
    pass.env.curbProfile.sections,
  );
  // Settlement dressing (wearStreets) finalizes roadMask/roadSurface/roadTiles after civil block
  // placement, so sync slope and stair tread tiles to the exact column tile owner before export.
  const syncedCivil = {
    ...civil,
    civilBlocks: syncRoadBlockTiles(
      civil.civilBlocks,
      pass.env,
      gridSize,
      source.terrain.size,
      cellSize,
      source.terrain.seaLevel,
    ),
  };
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
  const landUse = buildWorldLandUseMask({
    gridSize,
    size,
    cellSize,
    heights,
    seaLevel: source.terrain.seaLevel,
    riverMask: hydro.riverMask,
    waterLevel: hydro.waterLevel,
    roadMask: pass.roadMask,
    settlements: feat.settlements,
  });
  const scatters = generateWorldScatter(
    inputs.civilProfiles,
    source,
    feat.settlements,
    feat.roads,
    heights,
    bio.normals,
    bio.biomes,
    macro.climates,
    hydro.riverMask,
    hydro.waterLevel,
    gridSize,
    landUse,
    feat.caves,
    feat.cavePortalMask,
    importedTreeSpecies(inputs.ambient.growth, inputs.trees ?? {}),
    inputs.ambient.growth,
    feat.pois,
    pass.env.fixtures,
    feat.resolver,
    pass.roadMask,
  );
  return { feat, civil: syncedCivil, catalogs, bio, landUse, scatters };
};

const assertSiteContactsAndAnchors = (
  source: WorldSourceUnit,
  product: WorldProduct,
  file: string,
): void => {
  const { heights, gridSize, size, chunkSize } = product.heightfield;
  const colLevelAt = (x: number, z: number) =>
    sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z);
  const contactItems = product.settlements.flatMap((s) => {
    const spec = source.settlements.find((it) => it.name === s.name);
    return s.placements.map((p) => {
      const bSpec = spec?.buildings.find((b) => b.alias === p.alias);
      return {
        id: `${s.name}.${p.alias}`,
        box: p,
        ...(bSpec?.foundationRule ? { foundationRule: bSpec.foundationRule } : {}),
        ...(bSpec?.entryAnchor ? { entryAnchor: bSpec.entryAnchor } : {}),
        retainingThreshold: s.village?.retainingThreshold ?? 2,
      };
    });
  });
  const contactIssue = verifyFoundationContacts(contactItems, colLevelAt)[0];
  if (contactIssue) {
    throw new Error(`${file} ${contactIssue.id}: ${contactIssue.kind} (${contactIssue.delta})`);
  }
  const stations = [
    ...product.roads.flatMap((r) => r.points.map(([x, y, z]) => ({ x, y, z }))),
    ...product.settlements.flatMap((s) =>
      (s.village?.lanes ?? []).flatMap((l) => l.points.map(([x, y, z]) => ({ x, y, z }))),
    ),
  ];
  for (const item of contactItems) {
    if (!item.entryAnchor) continue;
    const snap = snapEntryAnchor(
      {
        box: item.box,
        entryAnchor: item.entryAnchor,
        ...(item.foundationRule ? { foundationRule: item.foundationRule } : {}),
      },
      stations,
      { retainingThreshold: item.retainingThreshold, supportAt: colLevelAt },
    );
    if (!snap.connected) throw new Error(`${file} ${item.id}: entry_anchor ${snap.reason}`);
  }
};

const CONSUMED_WORLD_OPTIONS = new Set([
  'S1:contour_bias',
  'S1:grade_mode',
  'S1:clearance_mask',
  'S3:corridor_band',
  'S3:coast_band',
  'S3:slope_range',
  'S3:elevation_range',
  'S3:along_edge',
  'S3:inset',
  'S3:poisson_spacing',
  'S3:exclude_mask',
  'S4:subdivision',
  'S4:axis_weights',
  'S4:spacing',
  'S4:setbacks',
  'S4:parcel_area',
  'S4:frontage_bounds',
  'S4:uses',
  'S4:contour_bias',
]);

/** Compiles a parsed `WorldSourceUnit` into a deterministic 1m-quantized voxel `WorldProduct`. */
export const compileWorld = (source: WorldSourceUnit, inputs: WorldCompileInputs): WorldProduct => {
  validateTerrain(inputs.civilProfiles, source, inputs.file);
  source = inputs.civilProfiles.themes.resolve(source, inputs.file);
  assertConsumedWorldOptions(source, inputs.file, CONSUMED_WORLD_OPTIONS);
  const flora = compileWorldFloraFields(
    inputs.floraSprites,
    inputs.ambient.plants,
    source.floraQueries,
  );
  const cameraViews = resolveWorldCameraViews(source, inputs);
  assertWorldTreeImports(inputs.ambient.growth, source, inputs.trees ?? {}, inputs.file);
  assertWorldNaturalImports(inputs.ambient.growth, source, inputs.naturalProps ?? {}, inputs.file);
  const highRelief = source.regions.some((region) => region.elevation >= 76);
  const macro = generateMacroTerrain(inputs.civilProfiles, source, highRelief);
  const sediment = applyTerrainErosion(
    macro.heights,
    macro.gridSize,
    macro.cellSize,
    source.terrain.erosion,
    source.terrain.seed,
    highRelief,
  );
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
        floodFloor: computeFloodFloorGrid(heights, hydro.waterLevel, seaLevel, gridSize, cellSize),
      }
    : {};
  const lockedPads = new Uint8Array(gridSize * gridSize);
  const pass = compileSettlementAndRoadPass(source, macro, hydro, protection, lockedPads, inputs);
  const { feat, civil, catalogs, bio, landUse, scatters } = compileLayoutFeatures(
    source,
    macro,
    sediment,
    hydro,
    protection,
    pass,
    inputs,
  );
  const { settlements } = feat;
  const heightfield = {
    size,
    chunkSize: source.terrain.chunkSize,
    chunksPerAxis: Math.round(size / source.terrain.chunkSize),
    chunkQuads: source.terrain.chunkQuads,
    gridSize,
    cellSize,
    seaLevel,
    oceanFloor: source.terrain.oceanFloor,
    heightMin: bio.heightMin,
    heightMax: bio.heightMax,
    heights,
    normals: bio.normals,
    temperature: macro.temperature,
    moisture,
    climates: macro.climates,
    climateProfiles: macro.climateProfiles,
    primaryClimate: macro.primaryClimate,
    biomeProfiles: bio.biomeProfiles,
    biomes: bio.biomes,
    splatmap: bio.splatmap,
    roadMask: pass.roadMask,
    roadSurface: pass.roadSurface,
    roadTiles: pass.env.roadTiles,
    roadBindings: pass.env.roadBindings,
    riverMask: hydro.riverMask,
    waterLevel: hydro.waterLevel,
    cavePortalMask: feat.cavePortalMask,
    skylight: feat.skylight,
  };
  const zones = compileWorldZones(
    source,
    heights,
    bio.normals,
    hydro.waterLevel,
    settlements,
    gridSize,
  );
  const navGraph = compileNavGraph(
    heightfield,
    settlements,
    feat.roads,
    feat.bridges,
    feat.caves,
    feat.landmarks,
    zones,
    civil.civilBlocks,
  );
  const living = compileLivingWorldState(
    inputs.look,
    inputs.ambient,
    inputs.ambience,
    {
      fixtures: pass.resolved,
      heightfield,
      settlements,
      bridges: feat.bridges,
      civilBlocks: civil.civilBlocks,
    },
    feat.pois,
    feat.landmarks,
    scatters,
    {
      presentClimates: bio.presentClimates,
      themes: inputs.civilProfiles.themes,
      rivers: hydro.rivers,
      waterfalls: feat.waterfalls,
      shoreMasks: hydro,
      boulevards: feat.boulevards,
      steadyLights:
        feat.boulevards.length > 0 && inputs.civilProfiles.themes.boulevard.features.steady_lights,
    },
    feat.caves,
    collectStructureLighting(settlements, catalogs.structures),
  );
  const product: WorldProduct = {
    kind: 'world',
    curbProfile: pass.env.curbProfile,
    stampKits: inputs.stampKits,
    fixtures: pass.resolved,
    id: source.id,
    source,
    look: inputs.look,
    cameraViews,
    water: resolveWorldWaterBodies(
      source,
      { heightfield, ...hydro, ...feat, settlements },
      inputs.water,
      inputs.file,
    ),
    ...catalogs,
    ...(inputs.models?.size ? { models: inputs.models } : {}),
    ...flora,
    heightfield,
    landUse,
    lakes: hydro.lakes,
    rivers: hydro.rivers,
    waterfalls: feat.waterfalls,
    crossings: feat.crossings,
    bridges: feat.bridges,
    caves: feat.caves,
    pois: feat.pois,
    landmarks: feat.landmarks,
    settlements: settlementWindows(settlements, inputs.look.anchorStage),
    roads: feat.roads,
    boulevards: feat.boulevards,
    scatters,
    zones,
    civilBlocks: civil.civilBlocks,
    z3Civil: civil.z3Civil,
    ...living,
    navGraph,
    climateOrder: inputs.civilProfiles.labels,
  };
  const problem = placementViolations(product)[0];
  if (problem) throw new Error(inputs.file + ' ' + problem);
  assertSiteContactsAndAnchors(source, product, inputs.file);
  return product;
};
