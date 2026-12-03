import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseWorldSource } from '../../src/project/world';
import { compileWorld } from '../../src/compiler/world';
import { compileExplicitBridges } from '../../src/compiler/world/poi';
import {
  buildDeclaredCanopyGlb,
  buildDeclaredCanopyMesh,
} from '../../src/export/targets/gltf/world/worldCanopy';
import {
  buildGreedyVoxelRegionMesh,
  buildWorldHorizonGlb,
} from '../../src/export/targets/gltf/world/worldMesh';
import { emitWaterSurfaceFromArrays } from '../../src/export/targets/gltf/world/worldWater';
import {
  renderWorldPerspectivePng,
  renderWorldTopMapPng,
} from '../../src/export/targets/gltf/world/worldQa';
import { renderWorldCameraPng } from '../../src/export/targets/gltf/world/worldQaView';
import { resolveWorldCameraFraming } from '../../src/export/targets/gltf/world/worldQaCam';

const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

const QA_DIR = process.env.ASHFOX_WORLD_QA_DIR ?? '';

const FROSTSPIRE_WORLD = `ashfox 1
world frostspire_basin {
  terrain { size = 256u; chunk_size = 64u; streaming = true; sea_level = 0; ocean_floor = -20; seed = 77; erosion { hydraulic = 0.7; thermal = 0.45; } hydrology { rivers = 4; lakes = true; } }
  atmosphere { preset = golden_hour; sun_elevation = 12deg; sun_azimuth = 235deg; clouds { altitude = 92; coverage = 0.42; } valley_mist { altitude = 18; density = 0.35; } }
  region valley_basin { landform = basin; at = (0, 0); radius = 124; elevation = 64; climate = temperate; blend = 24; }
  region frost_spire { landform = ridged_spire; at = (8, -14); radius = 60; elevation = 116; climate = tundra; blend = 18; }
  settlement greenvale {
    at = (-56, 46); radius = 22; safe_zone = 26; flatten { blend = 14; }
    place tavern as north_tavern { offset = (-4, 0, -4); facing = south; footprint = (8, 8); }
  }
  settlement spire_outpost {
    at = (64, -44); radius = 16; safe_zone = 20; flatten { blend = 10; }
    place watchtower as gate_tower { offset = (0, 0, 0); facing = south; footprint = (6, 6); }
  }
  road king_road { from = greenvale; through = [(-16, 30), (26, 8)]; to = spire_outpost; width = 5; max_slope = 0.24; surface = cobble; }
  bridge west_arch { on = king_road; at = (-38, 38); span = 12; style = arch; }
  cave frost_grotto { entrance = (-18, 18); path = [(-6, 8), (4, 0)]; radius = 4; kind = cavern; }
  poi waystone_west { asset = rune_pillar; at = (-36, 38); facing = east; scale = 1.2; }
  scatter oak_grove { asset = oak_tree; biome = [temperate_forest, temperate_grass]; density = 0.16; min_spacing = 7; avoid = [settlements, roads, water, cliffs]; cluster { radius = 14; count = 4; spacing = 5; } }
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
  compileWorld(parseWorldSource(`ashfox 1\nworld ${id} { ${body} }`, `${id}.ashfox`));

const runQaTests = (): void => {
  const frostProd = compileWorld(parseWorldSource(FROSTSPIRE_WORLD, 'frostspire.ashfox'));
  const archProd = compileWorld(parseWorldSource(ARCHIPELAGO_WORLD, 'archipelago.ashfox'));
  const blackFogWorld = quickWorld(
    'night_fog',
    'terrain { size = 64u; chunk_size = 64u; seed = 2; } atmosphere { preset = twilight; fog_color = #000000; fog_density = 0.01; } region core { landform = continent; at = (0, 0); radius = 40; elevation = 18; climate = temperate; }',
  );
  const defaultFogWorld = quickWorld(
    'default_fog',
    'terrain { size = 64u; chunk_size = 64u; seed = 2; } atmosphere { preset = twilight; fog_density = 0.01; } region core { landform = continent; at = (0, 0); radius = 40; elevation = 18; climate = temperate; }',
  );
  assert.notEqual(
    sha256(renderWorldPerspectivePng(blackFogWorld, 160, 100)),
    sha256(renderWorldPerspectivePng(defaultFogWorld, 160, 100)),
  );
  const tallPeakWorld = quickWorld(
    'tall_peak',
    'terrain { size = 64u; chunk_size = 64u; seed = 2; } region core { landform = continent; at = (0, 0); radius = 40; elevation = 48; climate = temperate; }',
  );
  assert.notEqual(
    sha256(renderWorldPerspectivePng(defaultFogWorld, 160, 100, { zoom: 0.1 })),
    sha256(renderWorldPerspectivePng(tallPeakWorld, 160, 100, { zoom: 0.1 })),
  );
  const withAtmos = (patch: Partial<typeof defaultFogWorld.source.atmosphere>) => ({
    ...defaultFogWorld,
    source: {
      ...defaultFogWorld.source,
      atmosphere: { ...defaultFogWorld.source.atmosphere, ...patch },
    },
  });
  assert.notEqual(
    sha256(renderWorldPerspectivePng(withAtmos({ fogDensity: 0 }), 160, 100)),
    sha256(renderWorldPerspectivePng(withAtmos({ fogDensity: 0.0005 }), 160, 100)),
  );
  const lowSun = withAtmos({ sunElevationDeg: 10, sunAzimuthDeg: 0 });
  const highSun = withAtmos({ sunElevationDeg: 80, sunAzimuthDeg: 180 });
  assert.notEqual(
    sha256(renderWorldPerspectivePng(lowSun, 160, 100)),
    sha256(renderWorldPerspectivePng(highSun, 160, 100)),
  );
  assert.notEqual(
    sha256(renderWorldTopMapPng(lowSun, 128)),
    sha256(renderWorldTopMapPng(highSun, 128)),
  );

  const wideTop = renderWorldTopMapPng(archProd, 320, 200);
  const pngDv = new DataView(wideTop.buffer, wideTop.byteOffset, wideTop.byteLength);
  assert.equal(pngDv.getUint32(16, false), 320);
  assert.equal(pngDv.getUint32(20, false), 200);
  assert.notEqual(
    sha256(
      renderWorldPerspectivePng(defaultFogWorld, 160, 100, {
        transparent: true,
      }),
    ),
    sha256(renderWorldPerspectivePng(defaultFogWorld, 160, 100)),
  );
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
  assert.equal(
    sha256(renderWorldPerspectivePng(frostProd, 160, 100, { azimuth: 32, elevation: 24 })),
    sha256(renderWorldPerspectivePng(frostProd, 160, 100, { azimuth: 32, elevation: 24 })),
  );

  const qaTarget = QA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-qa-'));
  try {
    fs.mkdirSync(qaTarget, { recursive: true });
    const renders: readonly [string, Uint8Array][] = [
      ['world-p2-1-vista.png', renderWorldPerspectivePng(frostProd, 640, 400)],
      [
        'world-p2-2-valley.png',
        renderWorldCameraPng(frostProd, [-36, 44, 62], [8, 36, -12], 640, 400),
      ],
      [
        'world-p2-3-settlement.png',
        renderWorldCameraPng(frostProd, [-68, 30, 56], [-30, 14, 28], 640, 400),
      ],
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
    meshes: { primitives: { attributes: { COLOR_0: number } }[] }[];
    accessors: { bufferView: number }[];
    bufferViews: { byteOffset: number; byteLength: number }[];
  };
  const colBv =
    ghDoc.bufferViews[
      ghDoc.accessors[ghDoc.meshes[0]!.primitives[0]!.attributes.COLOR_0]!.bufferView
    ]!;
  const cols = new Float32Array(
    grassHorizon.buffer,
    grassHorizon.byteOffset + 20 + ghJsonLen + 8 + colBv.byteOffset,
    colBv.byteLength / 4,
  );
  let hasGreenGrass = false;
  for (let i = 0; i < cols.length; i += 4) {
    if (cols[i + 1]! > cols[i]! + 0.1 && cols[i + 1]! > cols[i + 2]! + 0.1 && cols[i]! < 0.5) {
      hasGreenGrass = true;
      break;
    }
  }
  assert.ok(
    hasGreenGrass,
    'horizon vertex colors must bake green biome color instead of white tint',
  );

  const caveWorld = quickWorld(
    'open_cave',
    'terrain { size = 64u; chunk_size = 64u; seed = 6; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 20; climate = temperate; blend = 0; } cave grotto { entrance = (0, 10, 0); path = [(20, 10, 0)]; radius = 3; kind = cavern; }',
  );
  const caveMesh = buildGreedyVoxelRegionMesh(caveWorld, -32, -32, 64, 1, 4).terrain;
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
    if (my >= 9 && my <= 13 && Math.abs(mx - 20) < 0.2 && Math.abs(mz) < 3 && nx < -0.8) {
      caveEndCapCount += 1;
    }
  }
  assert.ok(caveWallCount >= 4, `expected inward cave sidewalls, got ${caveWallCount}`);
  assert.ok(caveEndCapCount >= 2, `expected cave terminal end cap, got ${caveEndCapCount}`);

  const waterMesh = emitWaterSurfaceFromArrays(
    grassWorld,
    new Float32Array([-1, -1, -20, -20]),
    new Float32Array(4),
    new Int8Array([1, 1, 3, 3]),
    2,
    0,
    0,
    1,
  )!;
  const waterTopVerts: number[] = [];
  for (let v = 0; v < waterMesh.normals.length / 3; v += 4) {
    if (waterMesh.normals[v * 3 + 1]! > 0.5) waterTopVerts.push(v);
  }
  assert.equal(waterTopVerts.length, 2, 'shallow and deep water rows must not merge');
  const uniqueWaterR = new Set<number>();
  for (const v of waterTopVerts) uniqueWaterR.add(waterMesh.colors[v * 4]!);
  assert.ok(uniqueWaterR.size >= 2, 'water quads must retain distinct depth colors');
};

const runSkylightCheck = (): void => {
  const flatWorld = quickWorld(
    'sky_flat',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 0; }',
  );
  const baseSkyMesh = buildGreedyVoxelRegionMesh(flatWorld, -32, -32, 64, 1, 4).terrain;
  const darkSky = new Float32Array(flatWorld.heightfield.skylight);
  for (let i = 0; i < Math.floor(darkSky.length / 2); i += 1) darkSky[i] = 0.25;
  const shadedWorld = {
    ...flatWorld,
    heightfield: { ...flatWorld.heightfield, skylight: darkSky },
  };
  const shadedSkyMesh = buildGreedyVoxelRegionMesh(shadedWorld, -32, -32, 64, 1, 4).terrain;
  assert.notEqual(
    sha256(new Uint8Array(new Float32Array(baseSkyMesh.colors).buffer)),
    sha256(new Uint8Array(new Float32Array(shadedSkyMesh.colors).buffer)),
    'skylight variation must split flat merges and preserve shaded vertex colors',
  );

  // Verify two stacked disjoint caves preserve solid rock between Y=8..14 on an intersecting riser
  const stackedWorld = quickWorld(
    'stacked_caves',
    'terrain { size = 64u; chunk_size = 64u; seed = 6; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 20; climate = temperate; blend = 0; } cave low_tunnel { entrance = (0, 6, 0); path = [(18, 6, 0)]; radius = 3; } cave high_tunnel { entrance = (0, 15, 0); path = [(18, 15, 0)]; radius = 3; }',
  );
  const stackedMesh = buildGreedyVoxelRegionMesh(stackedWorld, -32, -32, 64, 1, 4).terrain;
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

  // Verify explicit POIs appear in both perspective and top-down observation PNG renders
  const noPoiWorld = quickWorld(
    'poi_absent',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 0; }',
  );
  const withPoiWorld = quickWorld(
    'poi_present',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 0; } poi beacon { asset = rune_pillar; at = (0, 0); scale = 4; }',
  );
  assert.notEqual(
    sha256(renderWorldPerspectivePng(noPoiWorld, 160, 100)),
    sha256(renderWorldPerspectivePng(withPoiWorld, 160, 100)),
    'explicit POIs must be visible in 3D perspective observation renders',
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

  // Verify extreme out-of-world cave waypoint clips to world bounds without O(dist) allocation
  const farCaveUnit = parseWorldSource(
    'ashfox 1\nworld far_cave { terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; } cave far { entrance = (0, 10, 0); path = [(1000000000, 10, 0)]; radius = 3; } }',
    'far_cave.ashfox',
  );
  const farCaveStart = Date.now();
  const farCaveWorld = compileWorld(farCaveUnit);
  assert.ok(Date.now() - farCaveStart < 1500, 'far cave waypoint must clip to world bounds');
  assert.ok(farCaveWorld.caves[0]!.segments.length < 100);

  // Verify crossing bridge check uses projected deck half-span/half-width rather than radial span
  const deckSrc = parseWorldSource(
    'ashfox 1\nworld deck_check { terrain { size = 64u; chunk_size = 64u; seed = 2; } region flat { landform = continent; at = (0, 0); radius = 64; elevation = 10; climate = temperate; } road main { from = (-20, 0); to = (20, 0); width = 4; max_slope = 0.3; surface = cobble; } bridge span12 { on = main; at = (0, 0); span = 12; width = 4; style = arch; } }',
    'deck.ashfox',
  );
  const deckProd = compileWorld(deckSrc);
  const bridgeCheck = compileExplicitBridges(
    deckSrc,
    deckProd.heightfield.heights,
    deckProd.roads,
    [
      {
        id: 'outside',
        roadName: 'main',
        riverId: 'r1',
        position: [10, 10, 0],
        direction: [1, 0],
        spanWidth: 4,
        bridged: false,
      },
      {
        id: 'inside',
        roadName: 'main',
        riverId: 'r1',
        position: [5, 10, 1],
        direction: [1, 0],
        spanWidth: 4,
        bridged: false,
      },
    ],
    deckProd.heightfield.gridSize,
  );
  assert.equal(bridgeCheck.crossings[0]!.bridged, false, 'crossing at x=10 outside half-span 6');
  assert.equal(bridgeCheck.crossings[1]!.bridged, true, 'crossing at (5,1) inside 12x4 deck');

  // Verify cave exiting and re-entering the world preserves disconnected runs with no cross-bridge tunnel
  const loopCaveWorld = quickWorld(
    'loop_cave',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 36; climate = temperate; blend = 0; } cave loop { entrance = (0, 6, 0); path = [(100, 6, 0), (100, 6, 100), (0, 6, 100), (0, 6, 0)]; radius = 3; }',
  );
  assert.ok(
    loopCaveWorld.caves[0]!.segments.some((s) => s.breakBefore === true),
    're-entering cave leg must be marked with breakBefore',
  );
  const loopMesh = buildGreedyVoxelRegionMesh(loopCaveWorld, -32, -32, 64, 1, 4).terrain;
  for (let i = 0; i < loopMesh.indices.length; i += 3) {
    const ia = loopMesh.indices[i]! * 3;
    const ib = loopMesh.indices[i + 1]! * 3;
    const ic = loopMesh.indices[i + 2]! * 3;
    const mx = (loopMesh.positions[ia]! + loopMesh.positions[ib]! + loopMesh.positions[ic]!) / 3;
    const my =
      (loopMesh.positions[ia + 1]! + loopMesh.positions[ib + 1]! + loopMesh.positions[ic + 1]!) / 3;
    const mz =
      (loopMesh.positions[ia + 2]! + loopMesh.positions[ib + 2]! + loopMesh.positions[ic + 2]!) / 3;
    if (mx > 10 && mx < 30 && mz > 10 && mz < 30) {
      assert.ok(
        my >= 12,
        `disconnected clipped legs connected across interior at (${mx}, ${my}, ${mz})`,
      );
    }
  }
};

runQaTests();
runMeshAndHorizonChecks();
runSkylightCheck();
runCaveAndMistChecks();
