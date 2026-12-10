import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import type { GltfMaterial } from '../../src/export/targets/gltf/contract';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import {
  aoQuadUv1,
  buildTerrainAoLutPng,
} from '../../src/export/targets/gltf/world/worldTerrainAo';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { decodePrimitive, parseGlb } from './blockglb';
import { assertWindingMatchesNormals } from '../support/winding';

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    options?: {
      externalResourceFunction: (uri: string) => Promise<Uint8Array>;
    },
  ) => Promise<{
    issues: {
      numErrors: number;
      numWarnings: number;
      messages: { code: string }[];
    };
  }>;
};

const parseGlbJson = (glb: Uint8Array) => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  return JSON.parse(
    Buffer.from(glb.buffer, glb.byteOffset + 20, dv.getUint32(12, true)).toString('utf8'),
  );
};

type Bundle = ReturnType<typeof buildWorldGltfBundle>;

const validateChunk = async (bundle: Bundle, chunk: Bundle['chunks'][number]) => {
  const files = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
  const rep = await validator.validateBytes(chunk.glbBytes, {
    externalResourceFunction: async (uri) => files.get(`chunks/${uri}`) ?? new Uint8Array(),
  });
  const doc = parseGlbJson(chunk.glbBytes) as {
    images: { name?: string; uri?: string; bufferView?: number }[];
    materials: GltfMaterial[];
    extensionsRequired: string[];
    samplers: {
      magFilter: number;
      minFilter: number;
      wrapS: number;
      wrapT: number;
    }[];
  };
  assert.ok(doc.extensionsRequired.includes('KHR_texture_transform'));
  const terrain = doc.materials.find((material) => material.extras?.ashfoxTerrainArray);
  assert.ok(terrain);
  for (const texture of [
    terrain.pbrMetallicRoughness.baseColorTexture,
    terrain.pbrMetallicRoughness.metallicRoughnessTexture,
  ]) {
    const transform = texture?.extensions?.KHR_texture_transform;
    assert.deepEqual(transform?.scale, [0, 0], 'ordinary glTF viewers must not draw the sheet');
    assert.ok(transform?.offset?.every((value) => value > 0 && value < 1));
  }
  const hasScatter = doc.materials.some((m) => m.name === 'world_scatter');
  const expectedUris = bundle.textures
    .map((t) => t.path.replace(/^chunks\//u, ''))
    .filter((uri) => hasScatter || uri !== 'textures/terrain_normal.png');
  const n = expectedUris.length;
  assert.deepEqual(
    doc.images.slice(0, n).map((i) => [i.uri, i.bufferView]),
    expectedUris.map((uri) => [uri, undefined]),
  );
  const extra = doc.images.slice(n);
  assert.ok(extra.every((i) => i.name === 'water_ripple_normal' && i.bufferView !== undefined));
  assert.deepEqual(doc.samplers, [
    { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9728, minFilter: 9986, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 },
    ...(extra.length > 0 ? [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }] : []),
  ]);
  const codes = rep.issues.messages.map((m) => m.code);
  assert.ok(!codes.includes('IO_ERROR') && !codes.includes('IMAGE_NPOT_DIMENSIONS'), `${codes}`);
  return rep;
};

const sha256 = (d: Uint8Array | string) => crypto.createHash('sha256').update(d).digest('hex');

const FROSTSPIRE_WORLD = `ashfox 1
world frostspire_basin {
  import "../structures/trees/english_oak.ashfox" as english_oak;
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
  atmosphere {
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
  atmosphere { preset = clear_day; }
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
  const lut = buildTerrainAoLutPng();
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
  assert.equal(frostBundleA.horizonDrawCalls, 2, 'horizon terrain and separate water draw');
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

  // Verify non-divisible chunk_size stays strictly within chunk bounds at LOD2 (stepM = 4)
  const oddUnit = parseWorldSource(
    `ashfox 1
world odd_extent {
  terrain { size = 260u; chunk_size = 130u; streaming = true; seed = 11; }
  region ridge { landform = continent; at = (0, 0); radius = 110; elevation = 48; climate = temperate; }
}`,
    'odd.ashfox',
  );
  const oddProd = compileTestWorld(oddUnit);
  const oddLod2 = buildVoxelRegionMesh(oddProd, -130, -130, 130, 4);
  for (let i = 0; i < oddLod2.terrain.positions.length; i += 3) {
    const px = oddLod2.terrain.positions[i]!;
    const pz = oddLod2.terrain.positions[i + 2]!;
    assert.ok(px >= -130 - 1e-4 && px <= 1e-4, `LOD2 x=${px} exceeded chunk [-130, 0]`);
    assert.ok(pz >= -130 - 1e-4 && pz <= 1e-4, `LOD2 z=${pz} exceeded chunk [-130, 0]`);
  }
  const oddParsed = parseGlb(buildWorldHorizonGlb(oddProd));
  const oddNode = oddParsed.doc.nodes.find((n) => n.mesh === 0)!;
  const oddMesh = decodePrimitive(oddParsed.doc, oddParsed.bin, oddNode, 0);
  let [oMinX, oMaxX, oMinZ, oMaxZ] = [Infinity, -Infinity, Infinity, -Infinity];
  for (let i = 0; i < oddMesh.positions.length; i += 3) {
    oMinX = Math.min(oMinX, oddMesh.positions[i]!);
    oMaxX = Math.max(oMaxX, oddMesh.positions[i]!);
    oMinZ = Math.min(oMinZ, oddMesh.positions[i + 2]!);
    oMaxZ = Math.max(oMaxZ, oddMesh.positions[i + 2]!);
  }
  assert.ok(oMinX <= -800 && oMaxX >= 800, 'outer horizon rings extend >= 800m');
  assert.ok(oMinZ <= -800 && oMaxZ >= 800, 'outer horizon rings extend >= 800m');
  assert.ok(
    Math.abs((oMinX + 130) % 130) < 0.15 && Math.abs((oMaxX - 130) % 130) < 0.15,
    'horizon X extent stays chunkSize-aligned',
  );
  assert.ok(
    Math.abs((oMinZ + 130) % 130) < 0.15 && Math.abs((oMaxZ - 130) % 130) < 0.15,
    'horizon Z extent stays chunkSize-aligned',
  );

  const quickWorld = (id: string, body: string) =>
    compileTestWorld(parseWorldSource(`ashfox 1\nworld ${id} { ${body} }`, `${id}.ashfox`));
  // Verify 512m world scatter grounds to LOD0 voxel column surface and emits full-turn yaw rotations
  const wideProd = quickWorld(
    'wide_hills',
    `import "../structures/trees/scots_pine.ashfox" as scots_pine; terrain { size = 512u; chunk_size = 128u; streaming = true; seed = 19; }
  region hills { landform = alpine_valley; at = (0, 0); radius = 220; elevation = 84; climate = temperate; }
  scatter pines { asset = scots_pine; biome = [temperate_forest, temperate_grass, alpine_rock]; density = 0.25; min_spacing = 12; avoid = [water, cliffs]; }`,
  );
  assert.ok(wideProd.scatters.length >= 20, 'wide world should place scatter props');
  for (const inst of wideProd.scatters) {
    const colY = sampleVoxelColumnElevation(
      wideProd.heightfield.heights,
      wideProd.heightfield.gridSize,
      wideProd.heightfield.size,
      wideProd.heightfield.chunkSize,
      inst.position[0],
      inst.position[2],
    );
    assert.equal(inst.position[1], colY, 'scatter must sit exactly on LOD0 voxel column elevation');
  }
  const wideBundle = buildWorldGltfBundle(wideProd);
  const scatterChunk = wideBundle.chunks.find((c) => c.meta.scatterCount >= 4);
  assert.ok(scatterChunk, 'expected chunk with multiple scatter instances');
  const glb = scatterChunk.glbBytes;
  const chunkJson = parseGlbJson(glb) as {
    meshes: { name?: string; primitives: { attributes: { NORMAL?: number } }[] }[];
    nodes: { name?: string; children?: number[] }[];
  };
  const lod0Leaves = chunkJson.meshes.find((m) => m.name?.endsWith('_lod0_leaves'));
  assert.ok(lod0Leaves, 'chunk emits bounded LOD0 voxel leaf-block mesh for pine trees');
  assert.equal(lod0Leaves.primitives.length, 1, 'leaf blocks coalesce into 1 draw call');
  const leafNode = chunkJson.nodes.some((n) => Boolean(n.name?.endsWith('_LOD0_leaves')));
  assert.ok(leafNode, 'LOD0 voxel leaf-block node present');
  assert.equal(
    chunkJson.meshes.some(
      (m) => m.name?.endsWith('_lod0_scatter') || Boolean(m.name?.startsWith('scatter_')),
    ),
    false,
    'block-stamped pine trees must not emit legacy scatter meshes',
  );

  const flatMeta = buildWorldGltfBundle(
    quickWorld(
      'flat_bounds',
      `import "../structures/trees/english_oak.ashfox" as english_oak; terrain { size = 64u; chunk_size = 64u; streaming = true; seed = 4; }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 10; climate = temperate; blend = 0; } scatter oaks { asset = english_oak; biome = any; density = 0.4; min_spacing = 8; avoid = [water]; }`,
    ),
  ).chunks[0]!.meta;
  assert.ok(flatMeta.scatterCount >= 1);
  assert.ok(flatMeta.boundsMin[1] < flatMeta.heightMin, 'boundsMin.y must cover the world rim');
  assert.ok(
    flatMeta.boundsMax[1] > flatMeta.heightMax + 3,
    'boundsMax.y must cover scatter height',
  );

  const makeSurfaceWorld = (surface: string) =>
    buildWorldGltfBundle(
      quickWorld(
        `road_${surface}`,
        `terrain { size = 64u; chunk_size = 64u; streaming = true; seed = 4; }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; }
  road main_rd { from = (-20, 0); to = (20, 0); width = 6; max_slope = 0.3; surface = ${surface}; }`,
      ),
    );
  assert.notEqual(
    sha256(makeSurfaceWorld('dirt').chunks[0]!.glbBytes),
    sha256(makeSurfaceWorld('sand').chunks[0]!.glbBytes),
    'dirt vs sand road surfaces must emit distinct chunk GLB colors',
  );

  const oceanWorld = quickWorld(
    'deep_sea',
    'terrain { size = 64u; chunk_size = 64u; sea_level = 0; ocean_floor = -24; seed = 3; } region shoal { landform = basin; at = (0, 0); radius = 12; elevation = -16; climate = temperate; }',
  );
  const oceanBundle = buildWorldGltfBundle(oceanWorld);
  const horizonReport = await validator.validateBytes(oceanBundle.horizonGlbBytes);
  assert.equal(horizonReport.issues.numErrors + horizonReport.issues.numWarnings, 0);
  const hDoc = parseGlbJson(oceanBundle.horizonGlbBytes) as {
    meshes: { primitives: { attributes: { POSITION: number } }[] }[];
    accessors: { max?: number[] }[];
  };
  assert.equal(hDoc.meshes[0]!.primitives.length, 1);
  assert.ok(
    (hDoc.accessors[hDoc.meshes[0]!.primitives[0]!.attributes.POSITION]!.max?.[1] ?? -99) >= 0,
  );

  // Verify [LOD0, LOD1, LOD2] are direct children of root node without MSFT_lod
  const c0Doc = parseGlbJson(oceanBundle.chunks[0]!.glbBytes) as {
    extensionsUsed?: string[];
    nodes: {
      name: string;
      children?: number[];
      extras?: { ashfoxTier?: number; ashfoxLod?: { distances?: number[] } };
    }[];
  };
  assert.ok(!c0Doc.extensionsUsed?.includes('MSFT_lod'));
  const rootChildren = (c0Doc.nodes[0]!.children ?? []).map((idx) => c0Doc.nodes[idx]!);
  const tierNames = rootChildren
    .filter((n) => n.extras?.ashfoxTier !== undefined)
    .map((n) => n.name);
  assert.deepEqual(tierNames, ['c_0_0_LOD0', 'c_0_0_LOD1', 'c_0_0_LOD2']);
  for (const extra of rootChildren.filter((n) => n.extras?.ashfoxTier === undefined)) {
    assert.equal(extra.name, 'c_0_0_LOD0_flora');
  }
  assert.ok(Array.isArray(c0Doc.nodes[0]!.extras?.ashfoxLod?.distances));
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
