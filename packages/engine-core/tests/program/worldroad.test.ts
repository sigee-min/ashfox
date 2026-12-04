import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { compileTestWorld } from '../support/world';
import { createRoadProfile, resolveRoadProfileKind } from '../../src/compiler/world/roadGrade';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { resolveTerrainOrRoadCell } from '../../src/export/targets/gltf/world/worldSurfaceTable';
import { renderWorldPerspectivePng } from '../../src/export/targets/gltf/world/worldQa';
import { parseWorldSource } from '../../src/project/world';

const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

const testSplineRoadsAndThreeBandGrading = (): void => {
  const unit = parseWorldSource(
    `ashfox 1
world spline_probe {
  import "./keep.ashfox" as keep;
  import "./tower.ashfox" as tower;
  terrain { size = 128u; chunk_size = 64u; seed = 14; hydrology { rivers = 0; lakes = false; } }
  region ridge { landform = continent; at = (0, 0); radius = 60; elevation = 36; climate = temperate; blend = 16; }
  settlement alpha { at = (-40, 32); radius = 12; flatten { blend = 8; } place keep as k1 { offset = (0, 0, 0); facing = south; } }
  settlement beta { at = (38, -28); radius = 12; flatten { blend = 8; } place tower as t1 { offset = (0, 0, 0); facing = west; } }
  road paved_way { from = alpha; through = [(0, 12)]; to = beta; width = 5; max_slope = 0.25; surface = cobble; }
  route forest_path { kind = trail; from = alpha; to = (24, 38); width = 3; max_slope = 0.3; surface = dirt; }
}`,
    'spline_probe.ashfox',
  );
  const prod = compileTestWorld(unit);
  const road = prod.roads.find((r) => r.name === 'paved_way')!;
  assert.ok(road.points.length >= 25, 'spline road must be densely arc-length resampled');
  const segLens: number[] = [];
  for (let i = 1; i < road.points.length; i += 1) {
    const a = road.points[i - 1]!;
    const b = road.points[i]!;
    segLens.push(Math.hypot(b[0] - a[0], b[2] - a[2]));
  }
  const interiorLens = segLens.slice(2, -2);
  const minL = Math.min(...interiorLens);
  const maxL = Math.max(...interiorLens);
  const uniformCount = interiorLens.filter((len) => len >= 0.9 && len <= 1.4).length;
  assert.ok(minL > 0.05 && maxL <= 1.5, `expected bounded segment lengths (${minL}..${maxL})`);
  assert.ok(
    uniformCount / interiorLens.length >= 0.9,
    `expected >=90% uniform arc-length steps (${uniformCount}/${interiorLens.length})`,
  );

  const roadProf = createRoadProfile(resolveRoadProfileKind('road'), 5, 1);
  const trailProf = createRoadProfile(resolveRoadProfileKind('route', 'trail'), 3, 1);
  assert.ok(roadProf.curbWidth > 0 && roadProf.crownHeight > 0);
  assert.equal(trailProf.curbWidth, 0);

  let hasCore = false;
  let hasVerge = false;
  let hasEmbankment = false;
  for (let i = 0; i < prod.heightfield.roadMask.length; i += 1) {
    const m = prod.heightfield.roadMask[i]!;
    if (m >= 0.99) hasCore = true;
    else if (m >= 0.38 && m <= 0.85) hasVerge = true;
    else if (m > 0.01 && m < 0.35) hasEmbankment = true;
  }
  assert.ok(
    hasCore && hasVerge && hasEmbankment,
    '3-band roadMask (core/verge/embankment) required',
  );
};

const testVoxelBlockRoadPaletteAndZeroRibbonDrawCalls = (): void => {
  const unit = parseWorldSource(
    `ashfox 1
world voxel_road_probe {
  terrain { size = 128u; chunk_size = 64u; streaming = true; seed = 8; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; blend = 12; }
  road highway { from = (-48, -24); through = [(0, 4)]; to = (48, 28); width = 5; max_slope = 0.28; surface = cobble; }
  route forest_trail { kind = trail; from = (-40, 24); to = (36, 32); width = 3; max_slope = 0.3; surface = dirt; }
}`,
    'voxel_road_probe.ashfox',
  );
  const prod = compileTestWorld(unit);
  const bundle = buildWorldGltfBundle(prod);
  for (const chunk of bundle.chunks) {
    const dv = new DataView(
      chunk.glbBytes.buffer,
      chunk.glbBytes.byteOffset,
      chunk.glbBytes.byteLength,
    );
    const glbJson = JSON.parse(
      new TextDecoder().decode(chunk.glbBytes.subarray(20, 20 + dv.getUint32(12, true))),
    ) as { materials: { name?: string }[]; meshes: { name?: string; primitives: unknown[] }[] };
    const matNames = glbJson.materials.map((m) => m.name ?? '');
    assert.equal(
      matNames.includes('world_road_pbr'),
      false,
      'retired world_road_pbr must be absent',
    );
    // The macro material textures LOD1/LOD2 tops only; LOD0 draws terrain (+water).
    const lod0Mats = matNames.filter((n) => n !== 'world_voxel_terrain_macro');
    assert.equal(
      chunk.meta.drawCallsLod0,
      lod0Mats.length,
      `chunk (${chunk.cx},${chunk.cz}) LOD0 drawCalls must match terrain(+water) materials (${matNames})`,
    );
    // Terrain is one primitive; water and flora (when present) are separate LOD0 meshes on child nodes.
    assert.equal(glbJson.meshes[0]!.primitives.length, 1);
    const lod0Water = glbJson.meshes.filter((m) => m.name === `${glbJson.meshes[0]!.name}_water`);
    const lod0Flora = glbJson.meshes.filter((m) => m.name === `${glbJson.meshes[0]!.name}_flora`);
    assert.equal(1 + lod0Water.length + lod0Flora.length, lod0Mats.length);
  }

  const cobbleTiles = new Set<string>();
  const cobbleVergeTiles = new Set<string>();
  const dirtTiles = new Set<string>();
  for (let z = -8; z < 8; z += 1) {
    for (let x = -8; x < 8; x += 1) {
      const block = { wx: x, wz: z, y: 4, seed: 1 };
      cobbleTiles.add(resolveTerrainOrRoadCell(2, 1.0, 0, block).tile);
      cobbleVergeTiles.add(resolveTerrainOrRoadCell(2, 0.45, 0, block).tile);
      dirtTiles.add(resolveTerrainOrRoadCell(2, 0.85, 1, block).tile);
    }
  }
  assert.ok(
    cobbleTiles.has('cobble_road') &&
      cobbleTiles.has('riverbed_pebble') &&
      cobbleTiles.has('dirt_path'),
    `cobble road core must mix cobble_road, riverbed_pebble, and dirt_path, got ${[...cobbleTiles]}`,
  );
  assert.ok(
    cobbleVergeTiles.has('grass_top') && cobbleVergeTiles.has('riverbed_pebble'),
    `cobble road verge must transition organically with biome grass and gravel, got ${[...cobbleVergeTiles]}`,
  );
  assert.ok(
    dirtTiles.has('dirt_path') && dirtTiles.has('dirt') && dirtTiles.has('riverbed_pebble'),
    `dirt trail core must mix dirt_path, dirt, and pebble blocks, got ${[...dirtTiles]}`,
  );
};

const testHydrologyContinuityAndLakeTermination = (): void => {
  const showcaseDir = path.resolve(__dirname, '../../../../showcase/assets/worlds');
  for (const file of ['frostspire_basin.ashfox', 'aethelgard_openworld.ashfox']) {
    const src = fs.readFileSync(path.join(showcaseDir, file), 'utf8');
    const prod = compileTestWorld(parseWorldSource(src, file));
    const hf = prod.heightfield;
    for (let i = 0; i < hf.heights.length; i += 1) {
      if (hf.riverMask[i]! >= 0.22) {
        assert.ok(
          hf.waterLevel[i]! > Math.round(hf.heights[i]!),
          `${file}: river cell ${i} waterLevel (${hf.waterLevel[i]}) <= quantized h (${hf.heights[i]})`,
        );
      }
    }
    for (const r of prod.rivers) {
      for (const l of prod.lakes) {
        const firstInteriorIdx = r.points.findIndex(
          (p) => Math.hypot(p[0] - l.center[0], p[2] - l.center[1]) < l.radius * 0.65,
        );
        if (firstInteriorIdx >= 0) {
          const exitedAfter = r.points
            .slice(firstInteriorIdx + 1)
            .some((p) => Math.hypot(p[0] - l.center[0], p[2] - l.center[1]) > l.radius + 2);
          assert.equal(exitedAfter, false, `${file}: ${r.id} entered and exited across ${l.id}`);
        }
      }
      if (prod.source.terrain.edge === 'landlocked') {
        const end = r.points[r.points.length - 1]!;
        const gx = Math.max(
          0,
          Math.min(hf.gridSize - 1, Math.round((end[0] + hf.size * 0.5) / hf.cellSize)),
        );
        const gz = Math.max(
          0,
          Math.min(hf.gridSize - 1, Math.round((end[2] + hf.size * 0.5) / hf.cellSize)),
        );
        const endIdx = gz * hf.gridSize + gx;
        const endsInWater = hf.waterLevel[endIdx]! > hf.heights[endIdx]! + 0.05;
        const endsInLake = prod.lakes.some(
          (l) => Math.hypot(end[0] - l.center[0], end[2] - l.center[1]) <= l.radius * 1.6 + 4,
        );
        const endsAtConfluence = prod.rivers.some(
          (other) =>
            other.id !== r.id &&
            other.points.some((p) => Math.hypot(p[0] - end[0], p[2] - end[2]) <= hf.cellSize * 1.5),
        );
        assert.ok(
          endsInWater && (endsInLake || endsAtConfluence),
          `${file}: ${r.id} ended in dry land without pond/lake/confluence`,
        );
      }
    }
  }
};

const testUniformTerrainTexelDensityAndScatterQa = (): void => {
  const unit = parseWorldSource(
    `ashfox 1
world texel_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 16; climate = temperate; blend = 0; }
  scatter pines { asset = pine_tree; biome = any; density = 0.5; min_spacing = 6; avoid = [water]; }
}`,
    'texel_probe.ashfox',
  );
  const prod = compileTestWorld(unit);
  const mesh = buildVoxelRegionMesh(prod, -32, -32, 64, 1).terrain;
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const ia = mesh.indices[i]! * 3;
    const ib = mesh.indices[i + 1]! * 3;
    const ic = mesh.indices[i + 2]! * 3;
    const spanX =
      Math.max(mesh.positions[ia]!, mesh.positions[ib]!, mesh.positions[ic]!) -
      Math.min(mesh.positions[ia]!, mesh.positions[ib]!, mesh.positions[ic]!);
    const spanY =
      Math.max(mesh.positions[ia + 1]!, mesh.positions[ib + 1]!, mesh.positions[ic + 1]!) -
      Math.min(mesh.positions[ia + 1]!, mesh.positions[ib + 1]!, mesh.positions[ic + 1]!);
    const spanZ =
      Math.max(mesh.positions[ia + 2]!, mesh.positions[ib + 2]!, mesh.positions[ic + 2]!) -
      Math.min(mesh.positions[ia + 2]!, mesh.positions[ib + 2]!, mesh.positions[ic + 2]!);
    assert.ok(
      spanX <= 2.01 && spanY <= 2.01 && spanZ <= 2.01,
      'terrain quads must not stretch > 2m',
    );
  }

  const noScatter = { ...prod, scatters: [] };
  assert.notEqual(
    sha256(renderWorldPerspectivePng(prod, 160, 100)),
    sha256(renderWorldPerspectivePng(noScatter, 160, 100)),
    '3D QA perspective render must draw scatters',
  );
};

testSplineRoadsAndThreeBandGrading();
testVoxelBlockRoadPaletteAndZeroRibbonDrawCalls();
testHydrologyContinuityAndLakeTermination();
testUniformTerrainTexelDensityAndScatterQa();
console.log('worldroad tests ok');
