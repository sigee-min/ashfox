import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseWorldSource } from '../../src/project/world';
import { compileWorld } from '../../src/compiler/world';
import {
  buildWorldGltfBundle,
  buildWorldHorizonGlb,
} from '../../src/export/targets/gltf/worldGltf';
import { buildGreedyVoxelRegionMesh } from '../../src/export/targets/gltf/worldMesh';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import {
  renderWorldPerspectivePng,
  renderWorldTopMapPng,
} from '../../src/export/targets/gltf/worldQa';
import { evaluateWorldAudit } from '../../src/audit/world';

const validator = require('gltf-validator') as {
  validateBytes: (bytes: Uint8Array) => Promise<{
    issues: { numErrors: number; numWarnings: number; messages: unknown[] };
  }>;
};

const sha256 = (data: Uint8Array | string): string =>
  crypto.createHash('sha256').update(data).digest('hex');

const QA_DIR = process.env.ASHFOX_WORLD_QA_DIR ?? '';

const FROSTSPIRE_WORLD = `ashfox 1
world frostspire_basin {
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
    sun_elevation = 22deg;
    sun_azimuth = 235deg;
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
    elevation = 114;
    climate = tundra;
    blend = 18;
  }
  settlement greenvale {
    at = (-56, 46);
    radius = 22;
    safe_zone = 26;
    flatten { blend = 14; }
    place tavern as north_tavern { offset = (-4, 0, -4); facing = south; footprint = (8, 8); }
    place guild_hall as hall { offset = (8, 0, 6); facing = west; footprint = (10, 8); }
  }
  settlement spire_outpost {
    at = (64, -44);
    radius = 16;
    safe_zone = 20;
    flatten { blend = 10; }
    place watchtower as gate_tower { offset = (0, 0, 0); facing = south; footprint = (6, 6); }
  }
  road king_road {
    from = greenvale;
    through = [(-16, 30), (26, 8)];
    to = spire_outpost;
    width = 5;
    max_slope = 0.24;
    surface = cobble;
  }
  scatter oak_grove {
    asset = oak_tree;
    biome = [temperate_forest, temperate_grass];
    density = 0.16;
    min_spacing = 7;
    avoid = [settlements, roads, water, cliffs];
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
  terrain {
    size = 512u;
    chunk_size = 128u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -28;
    seed = 314;
    erosion { hydraulic = 0.55; thermal = 0.35; }
    hydrology { rivers = 5; lakes = true; }
  }
  atmosphere {
    preset = clear_day;
  }
  region sun_continent {
    landform = continent;
    at = (-125, -105);
    radius = 125;
    elevation = 88;
    climate = temperate;
    blend = 36;
  }
  region palm_atoll {
    landform = archipelago;
    at = (115, -90);
    radius = 110;
    elevation = 52;
    climate = tropical;
    blend = 30;
  }
  region ember_caldera {
    landform = caldera;
    at = (110, 118);
    radius = 95;
    elevation = 108;
    climate = volcanic;
    blend = 28;
  }
  region red_canyon {
    landform = canyon;
    at = (-115, 115);
    radius = 110;
    elevation = 78;
    climate = arid;
    blend = 32;
  }
  settlement port_haven {
    at = (-75, -62);
    radius = 22;
    safe_zone = 26;
    flatten { blend = 14; }
    place harbor_inn as harbor { offset = (0, 0, 0); facing = east; footprint = (8, 8); }
  }
  settlement mesa_camp {
    at = (-112, 84);
    radius = 18;
    safe_zone = 22;
    flatten { blend = 12; }
    place outpost as mesa_gate { offset = (0, 0, 0); facing = north; footprint = (6, 6); }
  }
  road west_tradeway {
    from = port_haven;
    through = [(-125, 10)];
    to = mesa_camp;
    width = 6;
    max_slope = 0.25;
    surface = cobble;
  }
  route sea_ferry {
    kind = ferry;
    from = port_haven;
    to = palm_atoll;
    width = 8;
  }
  scatter tropical_palms {
    asset = palm_tree;
    biome = [tropical_rainforest, beach_sand, savanna];
    density = 0.12;
    min_spacing = 10;
    avoid = [settlements, roads, water, cliffs];
  }
  scatter temperate_oaks {
    asset = oak_tree;
    biome = [temperate_forest, temperate_grass];
    density = 0.14;
    min_spacing = 9;
    avoid = [settlements, roads, water, cliffs];
  }
}`;

const runTests = async (): Promise<void> => {
  const frostUnit = parseWorldSource(FROSTSPIRE_WORLD, 'frostspire.ashfox');
  const frostProd = compileWorld(frostUnit);
  const frostBundleA = buildWorldGltfBundle(frostProd);
  const frostBundleB = buildWorldGltfBundle(frostProd);

  assert.equal(frostBundleA.chunks.length, 16);
  assert.equal(frostBundleA.horizonDrawCalls, 1);
  assert.equal(
    sha256(frostBundleA.horizonGlbBytes),
    sha256(frostBundleB.horizonGlbBytes),
    'horizon GLB must be deterministic',
  );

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
    assert.equal(c.heightBinBytes.byteLength, (frostProd.heightfield.chunkQuads + 1) ** 2 * 2);
    const rep = await validator.validateBytes(c.glbBytes);
    assert.equal(rep.issues.numErrors, 0, `${c.glbPath}: ${JSON.stringify(rep.issues.messages)}`);
    assert.equal(rep.issues.numWarnings, 0, `${c.glbPath}: ${JSON.stringify(rep.issues.messages)}`);
    if (c.meta.scatterCount > 0) instancedChunks += 1;
  }
  assert.ok(instancedChunks >= 1, 'at least one chunk must emit EXT_mesh_gpu_instancing scatter');

  const frostAudit = evaluateWorldAudit(frostProd, frostBundleA);
  assert.equal(frostAudit.passed, true, JSON.stringify(frostAudit.hardGates));

  const archUnit = parseWorldSource(ARCHIPELAGO_WORLD, 'archipelago.ashfox');
  const archProd = compileWorld(archUnit);
  const archBundle = buildWorldGltfBundle(archProd);
  assert.equal(archBundle.chunks.length, 16);
  const archHorizonRep = await validator.validateBytes(archBundle.horizonGlbBytes);
  assert.equal(archHorizonRep.issues.numErrors, 0, JSON.stringify(archHorizonRep.issues.messages));
  assert.equal(
    archHorizonRep.issues.numWarnings,
    0,
    JSON.stringify(archHorizonRep.issues.messages),
  );
  const archChunkRep = await validator.validateBytes(archBundle.chunks[0]!.glbBytes);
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
  const oddProd = compileWorld(oddUnit);
  const oddLod2 = buildGreedyVoxelRegionMesh(oddProd, -130, -130, 130, 4, 4);
  for (let i = 0; i < oddLod2.terrain.positions.length; i += 3) {
    const px = oddLod2.terrain.positions[i]!;
    const pz = oddLod2.terrain.positions[i + 2]!;
    assert.ok(px >= -130 - 1e-4 && px <= 1e-4, `LOD2 x=${px} exceeded chunk [-130, 0]`);
    assert.ok(pz >= -130 - 1e-4 && pz <= 1e-4, `LOD2 z=${pz} exceeded chunk [-130, 0]`);
  }
  const oddHorizon = buildWorldHorizonGlb(oddProd);
  const oddJsonLen = new DataView(oddHorizon.buffer, oddHorizon.byteOffset + 12, 4).getUint32(
    0,
    true,
  );
  const oddDoc = JSON.parse(new TextDecoder().decode(oddHorizon.subarray(20, 20 + oddJsonLen))) as {
    accessors: { min?: number[]; max?: number[] }[];
  };
  const posAcc = oddDoc.accessors[0]!;
  assert.ok(Math.abs(posAcc.min![0]! + 130) < 1e-3 && Math.abs(posAcc.max![0]! - 130) < 1e-3);
  assert.ok(Math.abs(posAcc.min![2]! + 130) < 1e-3 && Math.abs(posAcc.max![2]! - 130) < 1e-3);

  // Verify 512m world scatter grounds to LOD0 voxel column surface and emits full-turn yaw rotations
  const wideUnit = parseWorldSource(
    `ashfox 1
world wide_hills {
  terrain { size = 512u; chunk_size = 128u; streaming = true; seed = 19; }
  region hills { landform = alpine_valley; at = (0, 0); radius = 220; elevation = 84; climate = temperate; }
  scatter pines { asset = pine_tree; biome = [temperate_forest, temperate_grass, alpine_rock]; density = 0.25; min_spacing = 12; avoid = [water, cliffs]; }
}`,
    'wide.ashfox',
  );
  const wideProd = compileWorld(wideUnit);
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
  const glbText = new TextDecoder().decode(scatterChunk.glbBytes);
  const chunkJson = JSON.parse(
    glbText.slice(20, 20 + new DataView(scatterChunk.glbBytes.buffer, 12, 4).getUint32(0, true)),
  ) as {
    nodes: {
      extensions?: {
        EXT_mesh_gpu_instancing?: { attributes: { ROTATION: number } };
      };
    }[];
    accessors: { bufferView: number; count: number }[];
    bufferViews: { byteOffset: number; byteLength: number }[];
    buffers: { byteLength: number }[];
  };
  const rotAccIdx = chunkJson.nodes.find((n) => n.extensions?.EXT_mesh_gpu_instancing)?.extensions
    ?.EXT_mesh_gpu_instancing?.attributes.ROTATION;
  assert.ok(rotAccIdx !== undefined);
  const rotBv = chunkJson.bufferViews[chunkJson.accessors[rotAccIdx]!.bufferView]!;
  const jsonLen = new DataView(scatterChunk.glbBytes.buffer, 12, 4).getUint32(0, true);
  const binStart = 20 + jsonLen + 8;
  const quats = new Float32Array(
    scatterChunk.glbBytes.buffer,
    scatterChunk.glbBytes.byteOffset + binStart + rotBv.byteOffset,
    rotBv.byteLength / 4,
  );
  const minW = Math.min(
    ...Array.from({ length: quats.length / 4 }, (_, k) => Math.abs(quats[k * 4 + 3]!)),
  );
  assert.ok(minW < 0.9, `expected full 360deg yaw distribution (min |w|=${minW})`);

  // Verify flat chunk bounds still include terrain skirts below ground and scatter meshes above ground
  const flatScatterProd = compileWorld(
    parseWorldSource(
      `ashfox 1
world flat_bounds {
  terrain { size = 64u; chunk_size = 64u; streaming = true; seed = 4; }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 10; climate = temperate; blend = 0; }
  scatter oaks { asset = oak_tree; biome = any; density = 0.4; min_spacing = 8; avoid = [water]; }
}`,
      'flat.ashfox',
    ),
  );
  const flatBundle = buildWorldGltfBundle(flatScatterProd);
  const flatMeta = flatBundle.chunks[0]!.meta;
  assert.ok(flatMeta.scatterCount >= 1);
  assert.ok(flatMeta.boundsMin[1] < flatMeta.heightMin, 'boundsMin.y must cover chunk skirts');
  assert.ok(
    flatMeta.boundsMax[1] > flatMeta.heightMax + 3,
    'boundsMax.y must cover scatter height',
  );

  const makeSurfaceWorld = (surface: string) =>
    buildWorldGltfBundle(
      compileWorld(
        parseWorldSource(
          `ashfox 1
world road_${surface} {
  terrain { size = 64u; chunk_size = 64u; streaming = true; seed = 4; }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; }
  road main_rd { from = (-20, 0); to = (20, 0); width = 6; max_slope = 0.3; surface = ${surface}; }
}`,
          `${surface}.ashfox`,
        ),
      ),
    );
  const dirtBundle = makeSurfaceWorld('dirt');
  const sandBundle = makeSurfaceWorld('sand');
  assert.notEqual(
    sha256(dirtBundle.chunks[0]!.glbBytes),
    sha256(sandBundle.chunks[0]!.glbBytes),
    'dirt vs sand road surfaces must emit distinct chunk GLB colors',
  );

  const quickWorld = (id: string, body: string) =>
    compileWorld(parseWorldSource(`ashfox 1\nworld ${id} { ${body} }`, `${id}.ashfox`));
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
  const oceanWorld = quickWorld(
    'deep_sea',
    'terrain { size = 64u; chunk_size = 64u; sea_level = 0; ocean_floor = -24; seed = 3; } region shoal { landform = basin; at = (0, 0); radius = 12; elevation = -16; climate = temperate; }',
  );
  const oceanBundle = buildWorldGltfBundle(oceanWorld);
  const horizonReport = await validator.validateBytes(oceanBundle.horizonGlbBytes);
  assert.equal(horizonReport.issues.numErrors, 0);
  assert.equal(horizonReport.issues.numWarnings, 0);
  const parseGlbJson = (glb: Uint8Array) => {
    const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
    return JSON.parse(
      Buffer.from(glb.buffer, glb.byteOffset + 20, dv.getUint32(12, true)).toString('utf8'),
    );
  };
  const hDoc = parseGlbJson(oceanBundle.horizonGlbBytes) as {
    meshes: { primitives: { attributes: { POSITION: number } }[] }[];
    accessors: { max?: number[] }[];
  };
  assert.equal(hDoc.meshes[0]!.primitives.length, 1);
  assert.ok(
    (hDoc.accessors[hDoc.meshes[0]!.primitives[0]!.attributes.POSITION]!.max?.[1] ?? -99) >= 0,
  );
  const wideTop = renderWorldTopMapPng(archProd, 320, 200);
  const pngDv = new DataView(wideTop.buffer, wideTop.byteOffset, wideTop.byteLength);
  assert.equal(pngDv.getUint32(16, false), 320);
  assert.equal(pngDv.getUint32(20, false), 200);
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
  const transPersp = renderWorldPerspectivePng(defaultFogWorld, 160, 100, { transparent: true });
  const transWide = renderWorldTopMapPng(archProd, 320, 200, true);
  assert.notEqual(sha256(transPersp), sha256(renderWorldPerspectivePng(defaultFogWorld, 160, 100)));
  assert.notEqual(sha256(transWide), sha256(wideTop));

  // Verify alternative LOD1/LOD2 chunk nodes live in MSFT_lod.ids rather than active root children
  const c0Doc = parseGlbJson(oceanBundle.chunks[0]!.glbBytes) as {
    nodes: { name: string; children?: number[]; extensions?: { MSFT_lod?: { ids: number[] } } }[];
  };
  const rootChildNames = (c0Doc.nodes[0]!.children ?? []).map((idx) => c0Doc.nodes[idx]!.name);
  assert.ok(rootChildNames.includes('c_0_0_LOD0'));
  assert.equal(rootChildNames.includes('c_0_0_LOD1'), false);
  assert.equal(rootChildNames.includes('c_0_0_LOD2'), false);
  const lod0Node = c0Doc.nodes.find((n) => n.name === 'c_0_0_LOD0')!;
  assert.deepEqual(
    (lod0Node.extensions?.MSFT_lod?.ids ?? []).map((idx) => c0Doc.nodes[idx]!.name),
    ['c_0_0_LOD1', 'c_0_0_LOD2'],
  );

  const qaTarget = QA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-qa-'));
  try {
    fs.mkdirSync(qaTarget, { recursive: true });
    const frostMap = renderWorldTopMapPng(frostProd, 512);
    const frost3d = renderWorldPerspectivePng(frostProd, 640, 400);
    const archMap = renderWorldTopMapPng(archProd, 512);
    fs.writeFileSync(path.join(qaTarget, 'world-frostspire-map.png'), frostMap);
    fs.writeFileSync(path.join(qaTarget, 'world-frostspire-3d.png'), frost3d);
    fs.writeFileSync(path.join(qaTarget, 'world-archipelago-map.png'), archMap);
    assert.ok(frostMap.byteLength > 100 && frost3d.byteLength > 100 && archMap.byteLength > 100);
  } finally {
    if (!QA_DIR) fs.rmSync(qaTarget, { recursive: true, force: true });
  }
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = runTests();
if (Array.isArray(bucket)) {
  bucket.push(pending);
} else {
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
