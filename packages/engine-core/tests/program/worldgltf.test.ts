import { horizonDrawBudget } from '../../src/audit/world/drawBudget';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { NATURAL_PROP_IMPORTS, compileTestWorld } from '../support/world';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import {
  aoQuadUv1,
  buildTerrainAoLutPng,
} from '../../src/export/targets/gltf/world/worldTerrainAo';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { assertWindingMatchesNormals } from '../support/winding';
import { type Bundle, parseGlbJson, sha256, validateChunk, validator } from '../support/worldgltf';

// Split from the edge-case world checks in worldgltf2.test.ts: validated showcase-scale bundles.
const FROSTSPIRE_WORLD = `ashfox 1
world frostspire_basin {
  import "../structures/trees/english_oak.ashfox" as english_oak;
${NATURAL_PROP_IMPORTS}
  import "./tavern.ashfox" as tavern;
  import "./guild_hall.ashfox" as guild_hall;
  import "./watchtower.ashfox" as watchtower;
  terrain {
    size = 256u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -20;
    seed = 77;
    erosion { hydraulic = 0.7; thermal = 0.45; }
    hydrology { rivers = 4; lakes = true; }
  }
  look {
    preset = golden_hour;
    sun_elevation = 12deg;
    sun_azimuth = 235deg;
    clouds { altitude = 92; coverage = 0.42; }
    valley_mist { altitude = 18; density = 0.35; }
  }
  region valley_basin {
    landform = basin;
    at = (0, 0);
    radius = 124;
    elevation = 64;
    climate = temperate;
    blend = 24;
  }
  region frost_spire {
    landform = ridged_spire;
    at = (8, -14);
    radius = 60;
    elevation = 116;
    climate = tundra;
    blend = 18;
  }
  settlement greenvale {
    at = (-56, 46);
    radius = 22;
    safe_zone = 26;
    flatten { blend = 14; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      tavern as north_tavern { offset = (-4, 0, -4); facing = south; }
      guild_hall as hall { offset = (8, 0, 6); facing = west; }
    }
  }
  settlement spire_outpost {
    at = (64, -44);
    radius = 16;
    safe_zone = 20;
    flatten { blend = 10; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      watchtower as gate_tower { offset = (0, 0, 0); facing = south; }
    }
  }
  road king_road {
    from = greenvale;
    through = [(-16, 30), (26, 8)];
    to = spire_outpost;
    width = 5;
    max_slope = 0.24;
    surface = cobble;
  }
  bridge west_arch {
    on = king_road;
    at = (-38, 38);
    span = 12;
    style = arch;
  }
  bridge east_arch { on = king_road; at = (46.9, -23.0); span = 20; width = 8; style = arch; }
  cave frost_grotto {
    entrance = (-18, 18);
    path = [(-6, 8), (4, 0)];
    radius = 4;
    profile = karst_cavern;
  }
  poi waystone_west {
    asset = town_signpost;
    at = (-36, 38);
    facing = east;
    scale = 1.2;
  }
  scatter oak_grove {
    asset = english_oak;
    biome = [temperate_forest, temperate_grass];
    density = 0.16;
    min_spacing = 7;
    avoid = [settlements, roads, water, cliffs];
    cluster { radius = 14; count = 4; spacing = 5; }
  }
  scatter granite_rocks {
    asset = granite_boulder;
    biome = [tundra, alpine_rock];
    density = 0.08;
    min_spacing = 10;
    avoid = [settlements, roads, water];
  }
}`;

const ARCHIPELAGO_WORLD = `ashfox 1
world shattered_realms {
  import "../structures/trees/savanna_cypress.ashfox" as savanna_cypress; import "../structures/trees/english_oak.ashfox" as english_oak;
  import "./harbor_inn.ashfox" as harbor_inn;
  import "./outpost.ashfox" as outpost;
  terrain {
    size = 512u; chunk_size = 128u; streaming = true; sea_level = 0; ocean_floor = -28; seed = 314;
    erosion { hydraulic = 0.55; thermal = 0.35; }
    hydrology { rivers = 5; lakes = true; }
  }
  look { preset = sunlit_voxel; }
  region sun_continent { landform = continent; at = (-125, -105); radius = 125; elevation = 88; climate = temperate; blend = 36; }
  region palm_atoll { landform = archipelago; at = (115, -90); radius = 110; elevation = 52; climate = tropical; blend = 30; }
  region ember_caldera { landform = caldera; at = (110, 118); radius = 95; elevation = 108; climate = volcanic; blend = 28; }
  region red_canyon { landform = canyon; at = (-115, 115); radius = 110; elevation = 78; climate = arid; blend = 32; }
  settlement port_haven {
    at = (-75, -62); radius = 22; safe_zone = 26; flatten { blend = 14; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings { harbor_inn as harbor { offset = (0, 0, 0); facing = east; } }
  }
  settlement mesa_camp {
    at = (-112, 84); radius = 18; safe_zone = 22; flatten { blend = 12; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings { outpost as mesa_gate { offset = (0, 0, 0); facing = north; } }
  }
  road west_tradeway { from = port_haven; through = [(-95, 10)]; to = mesa_camp; width = 6; max_slope = 0.25; surface = cobble; }
  bridge west_bridge { on = west_tradeway; at = (-133.7, 2.8); span = 16; width = 6; style = timber; }
  route sea_ferry { kind = ferry; from = port_haven; to = palm_atoll; width = 8; }
  scatter tropical_palms { asset = savanna_cypress; biome = [tropical_rainforest, beach_sand, savanna]; density = 0.12; min_spacing = 10; avoid = [settlements, roads, water, cliffs]; }
  scatter temperate_oaks { asset = english_oak; biome = [temperate_forest, temperate_grass]; density = 0.14; min_spacing = 9; avoid = [settlements, roads, water, cliffs]; }
}`;

const assertAoAndFeatureGates = (
  frostProd: ReturnType<typeof compileTestWorld>,
  bundle: Bundle,
): void => {
  const lut = buildTerrainAoLutPng().bytes;
  assert.ok(lut.byteLength > 0 && aoQuadUv1(1)[0] > 0.9 && aoQuadUv1(0)[0] < 0.1, 'AO LUT ramp');
  for (const c of bundle.chunks) {
    const doc = parseGlbJson(c.glbBytes) as {
      meshes: {
        primitives: { attributes: Record<string, number>; material?: number }[];
      }[];
      materials: { occlusionTexture?: { texCoord?: number } }[];
      accessors: { count: number }[];
    };
    for (const prim of doc.meshes.flatMap((m) => m.primitives)) {
      if (doc.materials[prim.material ?? -1]?.occlusionTexture?.texCoord !== 1) continue;
      assert.notEqual(prim.attributes.TEXCOORD_1, undefined, `${c.glbPath}: needs TEXCOORD_1`);
      assert.equal(
        doc.accessors[prim.attributes.TEXCOORD_1!]!.count,
        doc.accessors[prim.attributes.POSITION!]!.count,
      );
    }
  }
  const bridge = frostProd.bridges[0]!;
  const bx = Math.floor(bridge.position[0] / 32) * 32;
  const bz = Math.floor(bridge.position[2] / 32) * 32;
  const bridgeChunk = buildVoxelRegionMesh(frostProd, bx, bz, 32, 1);
  assert.ok(bridgeChunk.terrain.positions.length / 12 >= 24);
  assert.equal(bridgeChunk.terrain.uv1!.length, (bridgeChunk.terrain.positions.length / 3) * 2);
  assertWindingMatchesNormals(bridgeChunk.terrain, '3d bridge pure-voxel chunk');
  const cave = frostProd.caves[0]!;
  const caveMesh = buildVoxelRegionMesh(
    frostProd,
    Math.floor(cave.entrance[0]) - 8,
    Math.floor(cave.entrance[2]) - 8,
    16,
    1,
  );
  const hasCaveCeiling = caveMesh.terrain.normals.some((v, idx) => idx % 3 === 1 && v < -0.5);
  assert.ok(hasCaveCeiling, 'carved cave ceiling downward normals present');
};

const runTests = async (): Promise<void> => {
  const frostUnit = parseWorldSource(FROSTSPIRE_WORLD, 'frostspire.ashfox');
  const frostProd = compileTestWorld(frostUnit);
  const frostBundleA = buildWorldGltfBundle(frostProd);
  const frostBundleB = buildWorldGltfBundle(frostProd);

  assert.equal(frostBundleA.chunks.length, 16);
  const horizonBudget = horizonDrawBudget(
    frostProd,
    readWorldManifest(JSON.parse(frostBundleA.manifestJson)),
  );
  assert.equal(horizonBudget, 11, 'terrain plus two draws for each of five manifest water looks');
  assert.equal(
    frostBundleA.horizonDrawCalls,
    10,
    'terrain plus five surface and four cascade water draws',
  );
  assert.ok(frostBundleA.horizonDrawCalls <= horizonBudget);
  assert.ok(frostBundleA.canopyGlbBytes && frostBundleA.canopyGlbBytes.byteLength > 0);
  const canopyRep = await validator.validateBytes(frostBundleA.canopyGlbBytes);
  assert.equal(canopyRep.issues.numErrors, 0, JSON.stringify(canopyRep.issues.messages));
  assert.equal(canopyRep.issues.numWarnings, 0, JSON.stringify(canopyRep.issues.messages));
  const manifestObj = JSON.parse(frostBundleA.manifestJson) as {
    edge?: string;
    vista?: { edge: string; azimuth?: number; elevation?: number; zoom?: number };
    textureFiles: string[];
    atmosphere: {
      alpenglow: number;
      mieHalo: number;
      clouds?: unknown;
      valleyMist?: unknown;
    };
  };
  assert.equal(manifestObj.edge, 'landlocked');
  assert.equal(manifestObj.vista, undefined);
  assert.deepEqual(
    manifestObj.textureFiles,
    frostBundleA.textures.map((t) => t.path),
  );
  assert.ok(manifestObj.atmosphere.alpenglow >= 0.8);
  assert.ok(manifestObj.atmosphere.mieHalo >= 0.7);
  assert.ok(manifestObj.atmosphere.valleyMist);
  assert.equal(sha256(frostBundleA.horizonGlbBytes), sha256(frostBundleB.horizonGlbBytes));

  const horizonRep = await validator.validateBytes(frostBundleA.horizonGlbBytes);
  assert.equal(horizonRep.issues.numErrors, 0, JSON.stringify(horizonRep.issues.messages));
  assert.equal(horizonRep.issues.numWarnings, 0, JSON.stringify(horizonRep.issues.messages));

  let instancedChunks = 0;
  for (let i = 0; i < frostBundleA.chunks.length; i += 1) {
    const c = frostBundleA.chunks[i]!;
    const cb = frostBundleB.chunks[i]!;
    assert.equal(sha256(c.glbBytes), sha256(cb.glbBytes));
    assert.equal(sha256(c.heightBinBytes), sha256(cb.heightBinBytes));
    assert.equal(c.metaJson, cb.metaJson);
    const rep = await validateChunk(frostBundleA, c);
    assert.equal(rep.issues.numErrors, 0, `${c.glbPath}: ${JSON.stringify(rep.issues.messages)}`);
    assert.equal(rep.issues.numWarnings, 0, `${c.glbPath}: ${JSON.stringify(rep.issues.messages)}`);
    if (c.meta.scatterCount > 0 || c.meta.poiCount > 0) instancedChunks += 1;
  }
  assert.ok(instancedChunks >= 1);

  const frostAudit = evaluateWorldAudit(frostProd, frostBundleA);
  assert.equal(frostAudit.passed, true, JSON.stringify(frostAudit.hardGates));
  assertAoAndFeatureGates(frostProd, frostBundleA);

  const archUnit = parseWorldSource(ARCHIPELAGO_WORLD, 'archipelago.ashfox');
  const archProd = compileTestWorld(archUnit);
  const archBundle = buildWorldGltfBundle(archProd);
  assert.equal(archBundle.chunks.length, 16);
  assert.equal(archBundle.canopyGlbBytes, undefined);
  const archChunkRep = await validateChunk(archBundle, archBundle.chunks[0]!);
  assert.equal(archChunkRep.issues.numErrors, 0, JSON.stringify(archChunkRep.issues.messages));
  assert.equal(archChunkRep.issues.numWarnings, 0, JSON.stringify(archChunkRep.issues.messages));
  const archAudit = evaluateWorldAudit(archProd, archBundle);
  assert.equal(archAudit.passed, true, JSON.stringify(archAudit.hardGates));
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = runTests();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
