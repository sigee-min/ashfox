import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseWorldSource } from '../../src/project/world';
import { compileWorld } from '../../src/compiler/world';
import { unpackWaterDepth } from '../support/winding';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { isPointOnBridgeDeck } from '../../src/compiler/world/bridgeDeck';
import { compileTestWorld } from '../support/world';
import {
  buildDeclaredCanopyGlb,
  buildDeclaredCanopyMesh,
} from '../../src/export/targets/gltf/world/worldCanopy';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import {
  caveMaskCeilingAt,
  computePointSkyAccess,
} from '../../src/export/targets/gltf/world/worldSkyLight';
import {
  atlasSlotAlbedoSrgb,
  atlasSlotIndex,
} from '../../src/export/targets/gltf/world/worldAtlas';
import { emitWaterSurfaceFromArrays } from '../../src/export/targets/gltf/world/worldWater';
import { renderWorldTopMapPng } from '../../src/export/targets/gltf/world/worldQa';
import {
  computeWorldPlayableBounds,
  resolveWorldCameraFraming,
  resolveWorldCameraSpawn,
} from '../../src/export/targets/gltf/world/worldQaCam';

const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

const QA_DIR = process.env.ASHFOX_WORLD_QA_DIR ?? '';

const FROSTSPIRE_WORLD = `ashfox 1
world frostspire_basin {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  import "./tavern.ashfox" as tavern;
  import "./watchtower.ashfox" as watchtower;
  terrain { size = 256u; chunk_size = 64u; streaming = true; sea_level = 0; ocean_floor = -20; seed = 77; erosion { hydraulic = 0.7; thermal = 0.45; } hydrology { rivers = 4; lakes = true; } }
  atmosphere { preset = golden_hour; sun_elevation = 12deg; sun_azimuth = 235deg; clouds { altitude = 92; coverage = 0.42; } valley_mist { altitude = 18; density = 0.35; } }
  region valley_basin { landform = basin; at = (0, 0); radius = 124; elevation = 64; climate = temperate; blend = 24; }
  region frost_spire { landform = ridged_spire; at = (8, -14); radius = 60; elevation = 116; climate = tundra; blend = 18; }
  settlement greenvale {
    at = (-56, 46); radius = 22; safe_zone = 26; flatten { blend = 14; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings { tavern as north_tavern { offset = (-4, 0, -4); facing = south; } }
  }
  settlement spire_outpost {
    at = (64, -44); radius = 16; safe_zone = 20; flatten { blend = 10; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings { watchtower as gate_tower { offset = (0, 0, 0); facing = south; } }
  }
  road king_road { from = greenvale; through = [(-16, 30), (26, 8)]; to = spire_outpost; width = 5; max_slope = 0.24; surface = cobble; }
  bridge west_arch { on = king_road; at = (-38, 38); span = 12; style = arch; }
  cave frost_grotto { entrance = (-18, 18); path = [(-6, 8), (4, 0)]; radius = 4; profile = karst_cavern; lighting = crystal; }
  poi waystone_west { asset = rune_pillar; at = (-36, 38); facing = east; scale = 1.2; }
  scatter oak_grove { asset = english_oak; biome = [temperate_forest, temperate_grass]; density = 0.16; min_spacing = 7; avoid = [settlements, roads, water, cliffs]; cluster { radius = 14; count = 4; spacing = 5; } }
}`;

const ARCHIPELAGO_WORLD = `ashfox 1
world shattered_realms {
  terrain { size = 512u; chunk_size = 128u; streaming = true; sea_level = 0; ocean_floor = -28; seed = 314; erosion { hydraulic = 0.55; thermal = 0.35; } hydrology { rivers = 5; lakes = true; } }
  atmosphere { preset = clear_day; }
  region sun_continent { landform = continent; at = (-125, -105); radius = 125; elevation = 88; climate = temperate; blend = 36; }
  region palm_atoll { landform = archipelago; at = (115, -90); radius = 110; elevation = 52; climate = tropical; blend = 30; }
  region ember_caldera { landform = caldera; at = (110, 118); radius = 95; elevation = 108; climate = volcanic; blend = 28; }
  region red_canyon { landform = canyon; at = (-115, 115); radius = 110; elevation = 78; climate = arid; blend = 32; }
}`;

const quickWorld = (id: string, body: string) =>
  compileTestWorld(parseWorldSource(`ashfox 1\nworld ${id} { ${body} }`, `${id}.ashfox`));

const runQaTests = (): void => {
  const frostProd = compileTestWorld(parseWorldSource(FROSTSPIRE_WORLD, 'frostspire.ashfox'));
  const archProd = compileTestWorld(parseWorldSource(ARCHIPELAGO_WORLD, 'archipelago.ashfox'));
  const defaultFogWorld = quickWorld(
    'default_fog',
    'terrain { size = 64u; chunk_size = 64u; seed = 2; } atmosphere { preset = twilight; fog_density = 0.01; } region core { landform = continent; at = (0, 0); radius = 40; elevation = 18; climate = temperate; }',
  );
  const withAtmos = (patch: Partial<typeof defaultFogWorld.source.atmosphere>) => ({
    ...defaultFogWorld,
    source: {
      ...defaultFogWorld.source,
      atmosphere: { ...defaultFogWorld.source.atmosphere, ...patch },
    },
  });
  const lowSun = withAtmos({ sunElevationDeg: 10, sunAzimuthDeg: 0 });
  const highSun = withAtmos({ sunElevationDeg: 80, sunAzimuthDeg: 180 });
  assert.notEqual(
    sha256(renderWorldTopMapPng(lowSun, 128)),
    sha256(renderWorldTopMapPng(highSun, 128)),
  );

  const wideTop = renderWorldTopMapPng(archProd, 320, 200);
  const pngDv = new DataView(wideTop.buffer, wideTop.byteOffset, wideTop.byteLength);
  assert.equal(pngDv.getUint32(16, false), 320);
  assert.equal(pngDv.getUint32(20, false), 200);
  assert.notEqual(sha256(renderWorldTopMapPng(archProd, 320, 200, true)), sha256(wideTop));

  const sampleHeightAt = (prod: typeof frostProd, wx: number, wz: number): number => {
    const hf = prod.heightfield;
    const half = hf.size * 0.5;
    const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
    const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
    return hf.heights[gz * hf.gridSize + gx]!;
  };
  const frostHalf = frostProd.heightfield.size * 0.5;
  for (const opts of [undefined, { azimuth: 32, elevation: 24, zoom: 1.05 }, { zoom: 0.1 }]) {
    const framing = resolveWorldCameraFraming(frostProd, opts);
    assert.ok(
      Math.abs(framing.camPos[0]) < frostHalf && Math.abs(framing.camPos[2]) < frostHalf,
      'landlocked camera must sit strictly inside terrain bounds',
    );
    const localH = sampleHeightAt(frostProd, framing.camPos[0], framing.camPos[2]);
    assert.ok(framing.camPos[1] > localH + 6, 'landlocked camera must clear local terrain');
  }
  const oceanProd = quickWorld(
    'ocean_vista',
    'terrain { size = 256u; chunk_size = 64u; edge = ocean; seed = 108; } region core { landform = continent; at = (0, 0); radius = 100; elevation = 66; climate = temperate; }',
  );
  const oceanFraming = resolveWorldCameraFraming(oceanProd, {
    azimuth: 38,
    elevation: 24,
    zoom: 1.05,
  });
  assert.ok(
    Math.hypot(oceanFraming.camPos[0], oceanFraming.camPos[2]) > oceanProd.heightfield.size * 0.5,
    'ocean camera must remain outside terrain bounds over open water',
  );
  assert.deepEqual(oceanFraming.lookAt, [
    0,
    oceanProd.heightfield.seaLevel +
      (oceanProd.heightfield.heightMax - oceanProd.heightfield.seaLevel) * 0.28,
    0,
  ]);
  const qaTarget = QA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-qa-'));
  try {
    fs.mkdirSync(qaTarget, { recursive: true });
    const renders: readonly [string, Uint8Array][] = [
      ['world-p2-4-overview.png', renderWorldTopMapPng(frostProd, 512)],
      ['world-p2-archipelago.png', renderWorldTopMapPng(archProd, 512)],
    ];
    for (const [file, bytes] of renders) {
      assert.ok(bytes.byteLength > 100, `expected valid PNG bytes for ${file}`);
      fs.writeFileSync(path.join(qaTarget, file), bytes);
    }
  } finally {
    if (!QA_DIR) fs.rmSync(qaTarget, { recursive: true, force: true });
  }
};

const runMeshAndHorizonChecks = (): void => {
  const grassWorld = quickWorld(
    'grass_horizon',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 0; }',
  );
  const grassHorizon = buildWorldHorizonGlb(grassWorld);
  const ghJsonLen = new DataView(grassHorizon.buffer, grassHorizon.byteOffset + 12, 4).getUint32(
    0,
    true,
  );
  const ghDoc = JSON.parse(
    Buffer.from(grassHorizon.buffer, grassHorizon.byteOffset + 20, ghJsonLen).toString('utf8'),
  ) as {
    meshes: { primitives: { attributes: Record<string, number> }[] }[];
    materials: { pbrMetallicRoughness: { baseColorTexture?: { index: number } } }[];
  };
  const ghAttrs = ghDoc.meshes[0]!.primitives[0]!.attributes;
  assert.equal(ghAttrs.COLOR_0, undefined, 'horizon carries no vertex colour (no baked light)');
  assert.ok(ghAttrs.TEXCOORD_0 !== undefined, 'horizon samples the albedo palette by UV');
  assert.ok(ghDoc.materials[0]!.pbrMetallicRoughness.baseColorTexture, 'horizon albedo palette');
  const [gr, gg, gb] = atlasSlotAlbedoSrgb(atlasSlotIndex('grass_top'));
  assert.ok(gg > gr + 5 && gg > gb + 20, 'grass slot albedo on the horizon palette is olive green');

  const caveWorld = quickWorld(
    'open_cave',
    'terrain { size = 64u; chunk_size = 64u; seed = 6; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 34; climate = temperate; blend = 0; } cave grotto { entrance = (0, 10, 0); path = [(20, 10, 0)]; radius = 3; profile = karst_cavern; }',
  );
  const caveMesh = buildVoxelRegionMesh(caveWorld, -32, -32, 64, 1).terrain;
  for (let i = 0; i < caveMesh.indices.length; i += 3) {
    const ia = caveMesh.indices[i]! * 3;
    const ib = caveMesh.indices[i + 1]! * 3;
    const ic = caveMesh.indices[i + 2]! * 3;
    if (Math.abs(caveMesh.normals[ia + 1]!) > 0.5) continue;
    const mx = (caveMesh.positions[ia]! + caveMesh.positions[ib]! + caveMesh.positions[ic]!) / 3;
    const my =
      (caveMesh.positions[ia + 1]! + caveMesh.positions[ib + 1]! + caveMesh.positions[ic + 1]!) / 3;
    const mz =
      (caveMesh.positions[ia + 2]! + caveMesh.positions[ib + 2]! + caveMesh.positions[ic + 2]!) / 3;
    assert.equal(
      mx >= 2 && mx <= 16 && Math.abs(mz) <= 2 && my > 9.2 && my < 12.8,
      false,
      `terrain riser sealed cave tunnel at (${mx}, ${my}, ${mz})`,
    );
  }
  // Verify cave interior emits left/right sidewalls and terminal cap facing inward
  let caveWallCount = 0;
  let caveEndCapCount = 0;
  for (let i = 0; i < caveMesh.indices.length; i += 3) {
    const ia = caveMesh.indices[i]! * 3;
    const ib = caveMesh.indices[i + 1]! * 3;
    const ic = caveMesh.indices[i + 2]! * 3;
    const [nx, ny, nz] = [
      caveMesh.normals[ia]!,
      caveMesh.normals[ia + 1]!,
      caveMesh.normals[ia + 2]!,
    ];
    if (Math.abs(ny) > 0.5) continue;
    const mx = (caveMesh.positions[ia]! + caveMesh.positions[ib]! + caveMesh.positions[ic]!) / 3;
    const my =
      (caveMesh.positions[ia + 1]! + caveMesh.positions[ib + 1]! + caveMesh.positions[ic + 1]!) / 3;
    const mz =
      (caveMesh.positions[ia + 2]! + caveMesh.positions[ib + 2]! + caveMesh.positions[ic + 2]!) / 3;
    if (
      my >= 9 &&
      my <= 13 &&
      mx > 1 &&
      mx < 20.5 &&
      Math.abs(Math.abs(mz) - 3) < 0.2 &&
      Math.abs(nz) > 0.8
    ) {
      caveWallCount += 1;
    }
    if (my >= 9 && my <= 13 && mx >= 19.5 && mx <= 23.5 && Math.abs(mz) < 3 && nx < -0.8) {
      caveEndCapCount += 1;
    }
  }
  assert.ok(caveWallCount >= 4, `expected inward cave sidewalls, got ${caveWallCount}`);
  assert.ok(caveEndCapCount >= 2, `expected cave terminal end cap, got ${caveEndCapCount}`);

  // Shallow (<3.5m) vs deep drop preserves distinct corner bathymetry on welded grid (4 quads, 0 T-junctions).
  const waterMesh = emitWaterSurfaceFromArrays(
    grassWorld,
    new Float32Array([-1, -1, -20, -20]),
    new Float32Array(4),
    2,
    0,
    0,
    1,
  )!;
  const countTopQuads = (m: typeof waterMesh) => {
    let n = 0;
    for (let v = 0; v < m.normals.length / 3; v += 4) if (m.normals[v * 3 + 1]! > 0.5) n += 1;
    return n;
  };
  assert.equal(countTopQuads(waterMesh), 4, 'welded grid emits 1 quad per wet cell');
  assert.ok(
    waterMesh.depth?.some((d) => {
      const m = unpackWaterDepth(d).depth;
      return m > 0.3 && m < 3.5;
    }),
    'shallow shore bathymetry preserved',
  );
  const deepMesh = emitWaterSurfaceFromArrays(
    grassWorld,
    new Float32Array([-10, -10, -20, -20]),
    new Float32Array(4),
    2,
    0,
    0,
    1,
  )!;
  assert.equal(countTopQuads(deepMesh), 4, 'welded deep grid emits 4 T-junction-free quads');
  assert.ok(
    deepMesh.depth?.some((d) => unpackWaterDepth(d).depth >= 3.5),
    'deep bathymetry preserved',
  );
};

const runSkylightCheck = (): void => {
  const flatWorld = quickWorld(
    'sky_flat',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 0; }',
  );
  const baseSkyMesh = buildVoxelRegionMesh(flatWorld, -32, -32, 64, 1).terrain;
  const relitWorld = quickWorld(
    'sky_flat_relit',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } atmosphere { sun_elevation = 55deg; sun_azimuth = 45deg; } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 0; }',
  );
  const relitMesh = buildVoxelRegionMesh(relitWorld, -32, -32, 64, 1).terrain;
  const darkSky = new Float32Array(flatWorld.heightfield.skylight);
  for (let i = 0; i < Math.floor(darkSky.length / 2); i += 1) darkSky[i] = 0.25;
  const shadedWorld = {
    ...flatWorld,
    heightfield: { ...flatWorld.heightfield, skylight: darkSky },
  };
  const shadedSkyMesh = buildVoxelRegionMesh(shadedWorld, -32, -32, 64, 1).terrain;
  const meshHash = (m: typeof baseSkyMesh): string =>
    sha256(
      new Uint8Array(
        new Float64Array([...m.positions, ...m.normals, ...m.uvs, ...m.indices]).buffer,
      ),
    );
  assert.equal(
    meshHash(baseSkyMesh),
    meshHash(relitMesh),
    'dynamic sun lighting must not reach terrain geometry, UVs or merges',
  );
  const baseUv1 = baseSkyMesh.uv1 ?? [];
  const shadedUv1 = shadedSkyMesh.uv1 ?? [];
  assert.ok(baseUv1.length > 0 && shadedUv1.length > 0, 'baked skylight populates TEXCOORD_1');
  let minShadedAo = 1;
  for (let i = 0; i < shadedUv1.length; i += 2) minShadedAo = Math.min(minShadedAo, shadedUv1[i]!);
  assert.ok(
    minShadedAo < 0.4,
    `baked sky visibility darkens TEXCOORD_1.x (got min=${minShadedAo})`,
  );

  // Verify two stacked disjoint caves preserve solid rock between Y=8..14 on an intersecting riser
  const stackedWorld = quickWorld(
    'stacked_caves',
    'terrain { size = 64u; chunk_size = 64u; seed = 6; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 20; climate = temperate; blend = 0; } cave low_tunnel { entrance = (0, 6, 0); path = [(18, 6, 0)]; radius = 3; } cave high_tunnel { entrance = (0, 15, 0); path = [(18, 15, 0)]; radius = 3; }',
  );
  const stackedMesh = buildVoxelRegionMesh(stackedWorld, -32, -32, 64, 1).terrain;
  let hasMidRockWall = false;
  for (let i = 0; i < stackedMesh.indices.length; i += 3) {
    const ia = stackedMesh.indices[i]! * 3;
    const ib = stackedMesh.indices[i + 1]! * 3;
    const ic = stackedMesh.indices[i + 2]! * 3;
    if (Math.abs(stackedMesh.normals[ia + 1]!) > 0.5) continue;
    const mx =
      (stackedMesh.positions[ia]! + stackedMesh.positions[ib]! + stackedMesh.positions[ic]!) / 3;
    const minY = Math.min(
      stackedMesh.positions[ia + 1]!,
      stackedMesh.positions[ib + 1]!,
      stackedMesh.positions[ic + 1]!,
    );
    const maxY = Math.max(
      stackedMesh.positions[ia + 1]!,
      stackedMesh.positions[ib + 1]!,
      stackedMesh.positions[ic + 1]!,
    );
    const mz =
      (stackedMesh.positions[ia + 2]! +
        stackedMesh.positions[ib + 2]! +
        stackedMesh.positions[ic + 2]!) /
      3;
    if (mx >= 2 && mx <= 16 && Math.abs(mz) <= 2 && minY >= 8 && maxY <= 14) {
      hasMidRockWall = true;
      break;
    }
  }
  assert.ok(
    hasMidRockWall,
    'disjoint stacked cave cuts must preserve solid rock wall between tunnels',
  );

  // Verify explicit POIs appear in top-down observation PNG maps
  const noPoiWorld = quickWorld(
    'poi_absent',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 0; }',
  );
  const withPoiWorld = quickWorld(
    'poi_present',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 0; } poi beacon { asset = rune_pillar; at = (0, 0); scale = 4; }',
  );
  assert.notEqual(
    sha256(renderWorldTopMapPng(noPoiWorld, 128)),
    sha256(renderWorldTopMapPng(withPoiWorld, 128)),
    'explicit POIs must be drawn in top-down observation maps',
  );
};

const runCaveAndMistChecks = (): void => {
  const t0 = Date.now();
  const megaCaveWorld = quickWorld(
    'mega_cave',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; blend = 0; } cave huge { entrance = (0, 8, 0); path = [(8, 8, 0)]; radius = 1000000; }',
  );
  assert.ok(Date.now() - t0 < 1500, 'mega cave radius must stay bounded by gridSize');
  assert.equal(megaCaveWorld.heightfield.cavePortalMask[0], 1);
  // A finite but world-dwarfing cave radius must not explode the sky-light cave mask index.
  const megaSkyStart = Date.now();
  const megaSegs = megaCaveWorld.caves.flatMap((c) => c.segments);
  assert.ok(Number.isFinite(caveMaskCeilingAt(megaSegs, 31, -31)), 'mega cave masks the world');
  // The huge entrance rim is the nearest opening, so every in-world column sees full sky.
  assert.equal(computePointSkyAccess(megaCaveWorld, 0, 8, 0), 1.0);
  assert.equal(computePointSkyAccess(megaCaveWorld, 31, 8, -31), 1.0);
  const megaRegion = buildVoxelRegionMesh(megaCaveWorld, -32, -32, 64, 1);
  assert.ok(megaRegion.terrain.indices.length > 0, 'mega cave region still exports');
  assert.ok(Date.now() - megaSkyStart < 5000, 'mega cave sky queries must stay bounded');

  // The cave mask is inclusive at the padded radius in both the point and the column query.
  const rimSeg = { center: [0, 10, 0], radius: 4.882762530298218, ceilingY: 20 };
  const rimProduct = {
    caves: [{ segments: [rimSeg], openings: [] }],
  } as unknown as WorldProduct;
  const rimSegs = rimProduct.caves[0]!.segments;
  assert.equal(computePointSkyAccess(rimProduct, 1, 10, 6), 0.03, 'rim column (1, 6) is inside');
  assert.equal(computePointSkyAccess(rimProduct, 1, 10, 6.001), 1.0, 'beyond rim is open sky');
  assert.ok(Number.isFinite(caveMaskCeilingAt(rimSegs, 1, 6)), 'rim column carries the mask');
  assert.equal(caveMaskCeilingAt(rimSegs, 1, 6.001), -Infinity, 'beyond rim has no mask');

  const zeroMistWorld = quickWorld(
    'zero_mist',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; } atmosphere { preset = clear_day; valley_mist { altitude = 12; density = 0; } } region plateau { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; }',
  );
  assert.equal(buildDeclaredCanopyMesh(zeroMistWorld), null);
  assert.equal(buildDeclaredCanopyGlb(zeroMistWorld), undefined);

  const lowMistWorld = quickWorld(
    'low_mist',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; } atmosphere { preset = clear_day; valley_mist { altitude = 12; density = 0.25; } clouds { altitude = 80; coverage = 0.5; } } region plateau { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; }',
  );
  const lowMistMesh = buildDeclaredCanopyMesh(lowMistWorld)!;
  assert.ok(Math.abs(lowMistMesh.colors[3]! - 0.25) < 1e-4, 'mist alpha must reflect density');
  assert.equal(
    lowMistMesh.indices.length,
    6,
    'clouds must be hard-cut leaving only valley mist quad',
  );

  // An extreme out-of-world cave waypoint is a bounds diagnostic before any O(dist) work
  const farCaveStart = Date.now();
  assert.throws(
    () =>
      parseWorldSource(
        'ashfox 1\nworld far_cave { terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; } cave far { entrance = (0, 10, 0); path = [(1000000000, 10, 0)]; radius = 3; } }',
        'far_cave.ashfox',
      ),
    /terrain square/,
  );
  assert.ok(Date.now() - farCaveStart < 1500, 'far cave waypoint must fail fast');

  // Verify crossing bridge check uses projected deck half-span/half-width rather than radial span
  const deckSrc = parseWorldSource(
    'ashfox 1\nworld deck_check { terrain { size = 64u; chunk_size = 64u; seed = 2; } region flat { landform = continent; at = (0, 0); radius = 64; elevation = 10; climate = temperate; } road main { from = (-20, 0); to = (20, 0); width = 4; max_slope = 0.3; surface = cobble; } bridge span12 { on = main; at = (0, 0); span = 12; width = 4; style = arch; } }',
    'deck.ashfox',
  );
  const deckProd = compileTestWorld(deckSrc);
  const deck = deckProd.bridges[0]!;
  assert.equal(isPointOnBridgeDeck(deck, 10, 0), false, 'x=10 lies outside half-span 6');
  assert.equal(isPointOnBridgeDeck(deck, 5, 1), true, '(5,1) lies inside the 12x4 deck');

  // A cave that leaves the world square is a bounds diagnostic, not a silently clipped tunnel
  assert.throws(
    () =>
      quickWorld(
        'loop_cave',
        'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 36; climate = temperate; blend = 0; } cave loop { entrance = (0, 6, 0); path = [(100, 6, 0), (100, 6, 100), (0, 6, 100), (0, 6, 0)]; radius = 3; }',
      ),
    /terrain square/,
  );
};

const runCameraSpawnAndPlayableBoundsChecks = (): void => {
  const sampleH = (prod: WorldProduct, wx: number, wz: number): number => {
    const hf = prod.heightfield;
    const half = hf.size * 0.5;
    const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
    const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
    return Math.max(hf.heights[gz * hf.gridSize + gx]!, hf.waterLevel[gz * hf.gridSize + gx]!);
  };
  const fixtures: readonly [string, WorldProduct][] = [
    ['basin', compileTestWorld(parseWorldSource(FROSTSPIRE_WORLD, 'frostspire.ashfox'))],
    [
      'ocean',
      quickWorld(
        'spawn_ocean',
        'terrain { size = 256u; chunk_size = 64u; edge = ocean; seed = 19; } region island { landform = continent; at = (0, 0); radius = 92; elevation = 58; climate = temperate; blend = 20; }',
      ),
    ],
    [
      'canyon',
      quickWorld(
        'spawn_canyon',
        'terrain { size = 256u; chunk_size = 64u; seed = 42; hydrology { rivers = 2; lakes = false; } } region gorge { landform = canyon; at = (0, 0); radius = 110; elevation = 68; climate = arid; blend = 24; }',
      ),
    ],
    [
      'walled_city',
      quickWorld(
        'spawn_city',
        'terrain { size = 256u; chunk_size = 64u; seed = 88; } region plain { landform = continent; at = (0, 0); radius = 115; elevation = 44; climate = temperate; blend = 20; } settlement citadel { at = (12, -16); radius = 26; safe_zone = 30; flatten { blend = 12; } }',
      ),
    ],
  ];
  for (const [label, prod] of fixtures) {
    const bounds = computeWorldPlayableBounds(prod);
    const half = prod.heightfield.size * 0.5;
    assert.equal(bounds.min[0], -half, `${label} bounds minX`);
    assert.equal(bounds.min[2], -half, `${label} bounds minZ`);
    assert.equal(bounds.max[0], half, `${label} bounds maxX`);
    assert.equal(bounds.max[2], half, `${label} bounds maxZ`);
    assert.ok(bounds.min[1] <= prod.heightfield.heightMin + 0.01, `${label} bounds minY`);
    assert.ok(bounds.max[1] >= prod.heightfield.heightMax - 0.01, `${label} bounds maxY`);
    const spawn = resolveWorldCameraSpawn(prod);
    const dist = Math.hypot(
      spawn.position[0] - spawn.target[0],
      spawn.position[1] - spawn.target[1],
      spawn.position[2] - spawn.target[2],
    );
    assert.ok(dist >= 38 && dist <= 72, `${label} spawn distance ${dist.toFixed(2)}m in 38..72m`);
    const camGround = sampleH(prod, spawn.position[0], spawn.position[2]);
    assert.ok(spawn.position[1] >= camGround + 6, `${label} camera clears terrain by >= 6m`);
    assert.ok(
      spawn.position[1] >= prod.heightfield.seaLevel + 4,
      `${label} camera clears sea level by >= 4m`,
    );
    for (let s = 1; s <= 18; s += 1) {
      const t = (s / 20) * 0.9;
      const sx = spawn.position[0] + (spawn.target[0] - spawn.position[0]) * t;
      const sy = spawn.position[1] + (spawn.target[1] - spawn.position[1]) * t;
      const sz = spawn.position[2] + (spawn.target[2] - spawn.position[2]) * t;
      assert.ok(sy >= sampleH(prod, sx, sz) + 2.5 - 1e-3, `${label} sightline step ${s} clear`);
    }
  }
};

runQaTests();
runMeshAndHorizonChecks();
runSkylightCheck();
runCaveAndMistChecks();
runCameraSpawnAndPlayableBoundsChecks();
