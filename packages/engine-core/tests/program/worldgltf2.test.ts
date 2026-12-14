// @exclusive-cpu
import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { decodePrimitive, parseGlb } from './blockglb';
import { parseGlbJson, sha256, validator } from '../support/worldgltf';

// Split from worldgltf.test.ts: chunk bounds, scatter grounding, surfaces and LOD node edge cases.
const runTests = async (): Promise<void> => {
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
  scatter pines { asset = scots_pine; biome = [temperate_forest, temperate_grass, alpine_rock]; density = 0.25; min_spacing = 12; avoid = [settlements, water, cliffs]; }`,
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
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 10; climate = temperate; blend = 0; } scatter oaks { asset = english_oak; biome = any; density = 0.4; min_spacing = 8; avoid = [settlements, water]; }`,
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
