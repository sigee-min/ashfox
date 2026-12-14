import { mock } from 'node:test';
import { lexProgramSource } from '../../src/project/program/syntax/lex';
import { verifyWaypoints } from './roadwaypoints';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { RIVER_PROBE_WORLD, PLAYABLE_WORLD } from '../support/sealworlds';

import { compileTestWorld, testWorldStructures, VILLAGE_TREE_IMPORTS } from '../support/world';
import { createRoadProfile, resolveRoadProfileKind } from '../../src/compiler/world/roadGrade';
import { applyTerrainErosion } from '../../src/compiler/world/erosion';
import { compileHydrology } from '../../src/compiler/world/hydrology';
import { applyPreHydrologySiteEnvelopes } from '../../src/compiler/world/hydroSite';
import { generateMacroTerrain } from '../../src/compiler/world/macro';
import { hasHighReliefRegion } from '../../src/compiler/world/relief';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';

import { resolveTerrainOrRoadCell } from '../../src/export/targets/gltf/world/worldSurfaceTable';
import { WorldInputError, parseWorldSource } from '../../src/project/world';

const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

const testWorldTokenBudget = (
  road: string,
  parse: (paths: string, crossing: string) => ReturnType<typeof parseWorldSource>,
): void => {
  const loops = Array.from(
    { length: 10 },
    (_, i) => 'for j in 0..120 { ' + road.replace('lane', 'lane' + i + '_${j}') + ' }',
  ).join('\n');
  assert.equal(parse(loops, '').roads.length, 1200);
  // Isolate the raw token boundary from the earlier 20,000-code-unit source guard.
  const sourceLexer: typeof import('../../src/project/source/lexer') = require('../../src/project/source/lexer');
  const lengthGuard = mock.getter(sourceLexer, 'sourceLengthDiagnostic', () => () => null);
  try {
    const manyRoads = Array.from({ length: 1200 }, (_, i) => road.replace('lane', 'lane' + i)).join(
      '\n',
    );
    assert.ok(lexProgramSource(manyRoads).tokens.length > 32_000);
    assert.equal(parse(manyRoads, '').roads.length, 1200);
    assert.throws(
      () => parse(manyRoads, 'x = @; y = ;'),
      (error) => {
        assert.ok(error instanceof WorldInputError);
        assert.match(error.message, /Unexpected character.*@/);
        assert.deepEqual(
          error.diagnostics.map((d) => d.code),
          ['world.syntax'],
        );
        return true;
      },
    );
  } finally {
    lengthGuard.mock.restore();
  }
};

const testPathNames = (): void => {
  const road = 'road lane { from = (-20, 0); to = (20, 0); width = 4; surface = stone; }';
  const route =
    'route lane { kind = trail; from = (-20, 12); to = (20, 12); width = 3; surface = dirt; }';
  const bridge = 'bridge deck { on = lane; at = (0, 0); span = 12; width = 4; style = arch; }';
  const parse = (paths: string, crossing: string) =>
    parseWorldSource(
      `ashfox 1
world names {
  terrain { size = 64u; chunk_size = 32u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region land { landform = continent; at = (0, 0); radius = 32; elevation = 10; climate = temperate; }
  ${paths}
  ${crossing}
}`,
      'names.ashfox',
    );
  testWorldTokenBudget(road, parse);
  for (const crossing of ['', bridge]) {
    for (const [first, second] of [
      [road, route],
      [route, road],
    ] as const) {
      assert.throws(
        () => parse(`${first}\n${second}`, crossing),
        (error: unknown) =>
          error instanceof WorldInputError &&
          error.detail.actual === 'lane' &&
          error.detail.expected === `unique ${second.split(' ')[0]} name` &&
          error.detail.span?.start.line === 6,
      );
    }
  }
  const product = compileTestWorld(parse(road + route.replace('lane', 'trailway'), bridge));
  assert.deepEqual(
    product.roads.map((r) => r.name),
    ['lane', 'trailway'],
  );
  assert.deepEqual(
    product.bridges.map((b) => b.roadName),
    ['lane'],
  );
};
testPathNames();
verifyWaypoints();

const testSplineRoadsAndThreeBandGrading = (): void => {
  const unit = parseWorldSource(
    `ashfox 1
world spline_probe {
${VILLAGE_TREE_IMPORTS}
  import "./keep.ashfox" as keep;
  import "./tower.ashfox" as tower;
  terrain { size = 128u; chunk_size = 64u; seed = 14; hydrology { rivers = 0; lakes = false; } }
  region ridge { landform = continent; at = (0, 0); radius = 60; elevation = 36; climate = temperate; blend = 16; }
  settlement alpha { at = (-40, 32); radius = 12; flatten { blend = 8; } buildings { keep as k1 { offset = (0, 0, 0); facing = south; } } }
  settlement beta { at = (38, -28); radius = 12; flatten { blend = 8; } buildings { tower as t1 { offset = (0, 0, 0); facing = west; } } }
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
  assert.ok(roadProf.curbWidth > 0 && roadProf.crownHeight === 0);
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
    ) as {
      materials: { name?: string }[];
      meshes: { name?: string; primitives: { material?: number }[] }[];
    };
    const matNames = glbJson.materials.map((m) => m.name ?? '');
    assert.equal(
      matNames.includes('world_road_pbr'),
      false,
      'retired world_road_pbr must be absent',
    );
    // Terrain is one primitive; water and flora (when present) are separate LOD0 meshes on child nodes.
    assert.equal(glbJson.meshes[0]!.primitives.length, 1);
    const lod0Water = glbJson.meshes.filter((m) => m.name === `${glbJson.meshes[0]!.name}_water`);
    const lod0Flora = glbJson.meshes.filter((m) => m.name === `${glbJson.meshes[0]!.name}_flora`);
    const lod0MatIndices = new Set<number>(
      [glbJson.meshes[0]!, ...lod0Water, ...lod0Flora].flatMap((m) =>
        m.primitives.map((p) => p.material).filter((idx): idx is number => idx !== undefined),
      ),
    );
    assert.equal(
      chunk.meta.drawCallsLod0,
      lod0MatIndices.size,
      `chunk (${chunk.cx},${chunk.cz}) LOD0 drawCalls must match LOD0 materials (${matNames})`,
    );
    assert.equal(1 + lod0Water.length + lod0Flora.length, lod0MatIndices.size);
  }

  const cobbleTiles = new Set<string>();
  const cobbleCurbTiles = new Set<string>();
  const cobbleOuterTiles = new Set<string>();
  const dirtTiles = new Set<string>();
  const dirtShoulderTiles = new Set<string>();
  for (let z = -64; z < 64; z += 2) {
    for (let x = -64; x < 64; x += 2) {
      const block = { wx: x, wz: z, y: 4, seed: 1 };
      cobbleTiles.add(resolveTerrainOrRoadCell(2, 1.0, 0, block).tile);
      cobbleCurbTiles.add(resolveTerrainOrRoadCell(2, 0.45, 0, block).tile);
      cobbleOuterTiles.add(resolveTerrainOrRoadCell(2, 0.25, 0, block).tile);
      dirtTiles.add(resolveTerrainOrRoadCell(2, 0.85, 1, block).tile);
      dirtShoulderTiles.add(resolveTerrainOrRoadCell(2, 0.45, 1, block).tile);
    }
  }
  assert.deepEqual(
    [...cobbleTiles],
    ['cobble_road'],
    `cobble road core must stay pure cobble_road with zero rock/pebble/dirt speckles, got ${[...cobbleTiles]}`,
  );
  assert.deepEqual(
    [...cobbleCurbTiles],
    ['bridge_arch'],
    `cobble road curb edge must resolve deterministically to cut-stone bridge_arch, got ${[...cobbleCurbTiles]}`,
  );
  assert.deepEqual(
    [...cobbleOuterTiles],
    ['grass_top'],
    `outer embankment outside curb must resolve cleanly to biome grass_top, got ${[...cobbleOuterTiles]}`,
  );
  assert.deepEqual(
    [...dirtTiles],
    ['dirt_path'],
    `dirt trail center must stay cohesive dirt_path without noise confetti, got ${[...dirtTiles]}`,
  );
  assert.deepEqual(
    [...dirtShoulderTiles],
    ['dirt'],
    `dirt trail linear shoulder must stay deterministic dirt, got ${[...dirtShoulderTiles]}`,
  );
};

const assertHydrologyBankContainment = (file: string, src: string): void => {
  const unit = parseWorldSource(src, file);
  const macro = generateMacroTerrain(unit, hasHighReliefRegion(unit.regions));
  applyTerrainErosion(
    macro.heights,
    macro.gridSize,
    macro.cellSize,
    unit.terrain.erosion,
    unit.terrain.seed,
  );
  const siteLocked = applyPreHydrologySiteEnvelopes(
    unit,
    macro.heights,
    macro.gridSize,
    unit.terrain.size,
    macro.cellSize,
  );
  const hydro = compileHydrology(
    macro.heights,
    macro.moisture,
    macro.gridSize,
    unit.terrain.size,
    macro.cellSize,
    unit.terrain.seaLevel,
    unit.terrain.hydrology,
    unit.terrain.edge,
    siteLocked,
  );
  const n = macro.gridSize;
  for (let z = 1; z < n - 1; z += 1) {
    for (let x = 1; x < n - 1; x += 1) {
      const i = z * n + x;
      if (hydro.riverMask[i]! < 0.22) continue;
      for (const ni of [i - 1, i + 1, i - n, i + n]) {
        const isDry =
          hydro.riverMask[ni]! < 0.22 &&
          hydro.waterLevel[ni]! <= Math.round(macro.heights[ni]!) + 0.05;
        if (isDry) {
          assert.ok(
            hydro.waterLevel[i]! <= Math.round(macro.heights[ni]!) - 0.119,
            `${file}: river cell (${x},${z}) waterLevel=${hydro.waterLevel[i]} exceeds bank-0.12 (${Math.round(macro.heights[ni]!) - 0.12})`,
          );
        }
      }
    }
  }
};

const testHydrologyContinuityAndLakeTermination = (): void => {
  for (const [file, src] of [
    ['mountain.ashfox', RIVER_PROBE_WORLD],
    ['valley.ashfox', PLAYABLE_WORLD],
  ] as const) {
    const sourcePath = `assets/worlds/${file}`;
    assertHydrologyBankContainment(sourcePath, src);
    const prod = compileTestWorld(parseWorldSource(src, sourcePath));
    const hf = prod.heightfield;
    const n = hf.gridSize;
    for (let i = 0; i < hf.heights.length; i += 1) {
      if (hf.riverMask[i]! >= 0.22) {
        assert.ok(
          hf.waterLevel[i]! > Math.round(hf.heights[i]!),
          `${file}: river cell ${i} waterLevel (${hf.waterLevel[i]}) <= quantized h (${hf.heights[i]})`,
        );
        const x = i % n;
        const z = (i - x) / n;
        if (x > 0 && x + 1 < n && z > 0 && z + 1 < n) {
          for (const ni of [i - 1, i + 1, i - n, i + n]) {
            const nx = -hf.size * 0.5 + (ni % n) * hf.cellSize;
            const nz = -hf.size * 0.5 + ((ni - (ni % n)) / n) * hf.cellSize;
            const nearBridge = prod.bridges.some(
              (b) => Math.hypot(nx - b.position[0], nz - b.position[2]) <= b.span * 0.75 + 2,
            );
            const isDry =
              !nearBridge &&
              hf.riverMask[ni]! < 0.22 &&
              hf.roadMask[ni]! < 0.05 &&
              hf.waterLevel[ni]! <= Math.round(hf.heights[ni]!) + 0.05;
            if (isDry) {
              assert.ok(
                hf.waterLevel[i]! <= Math.round(hf.heights[ni]!) - 0.119,
                `${file}: final river cell ${i} waterLevel=${hf.waterLevel[i]} > dry bank-0.12 (${Math.round(hf.heights[ni]!) - 0.12})`,
              );
            }
          }
        }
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
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  terrain { size = 64u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 16; climate = temperate; blend = 0; }
  scatter pines { asset = scots_pine; biome = any; density = 0.5; min_spacing = 6; avoid = [settlements, water]; }
}`,
    'texel_probe.ashfox',
  );
  const prod = compileTestWorld(unit);
  const mesh = buildVoxelRegionMesh(prod, -32, -32, 64, 1).terrain;
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const [va, vb, vc] = [mesh.indices[i]!, mesh.indices[i + 1]!, mesh.indices[i + 2]!];
    const [ia, ib, ic] = [va * 3, vb * 3, vc * 3];
    const [e1x, e1y, e1z] = [
      mesh.positions[ib]! - mesh.positions[ia]!,
      mesh.positions[ib + 1]! - mesh.positions[ia + 1]!,
      mesh.positions[ib + 2]! - mesh.positions[ia + 2]!,
    ];
    const [e2x, e2y, e2z] = [
      mesh.positions[ic]! - mesh.positions[ia]!,
      mesh.positions[ic + 1]! - mesh.positions[ia + 1]!,
      mesh.positions[ic + 2]! - mesh.positions[ia + 2]!,
    ];
    const worldArea =
      0.5 * Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x);
    if (worldArea <= 1e-6) continue;
    const [ua, ub, uc] = [va * 2, vb * 2, vc * 2];
    const [u1, v1] = [mesh.uvs[ub]! - mesh.uvs[ua]!, mesh.uvs[ub + 1]! - mesh.uvs[ua + 1]!];
    const [u2, v2] = [mesh.uvs[uc]! - mesh.uvs[ua]!, mesh.uvs[uc + 1]! - mesh.uvs[ua + 1]!];
    const uvArea = 0.5 * Math.abs(u1 * v2 - u2 * v1);
    assert.ok(
      Math.abs(uvArea / worldArea - 1) < 1e-3,
      `greedy terrain quad must preserve 1m texel density (ratio=${uvArea / worldArea})`,
    );
  }

  const noScatter = { ...prod, scatters: [] };
  assert.notEqual(
    sha256(buildWorldGltfBundle(prod).chunks[0]!.glbBytes),
    sha256(buildWorldGltfBundle(noScatter).chunks[0]!.glbBytes),
    'world chunk GLB must include instanced scatters',
  );
};

const testWideBasinLakeCapUniformity = (): void => {
  const n = 33;
  const heights = new Float32Array(n * n).fill(30);
  for (let z = 1; z < n - 1; z += 1) {
    for (let x = 1; x < n - 1; x += 1) heights[z * n + x] = 10;
  }
  heights[(n - 1) * n + 16] = 20;
  const hydro = compileHydrology(
    heights,
    new Float32Array(n * n).fill(0.5),
    n,
    32,
    1,
    0,
    { rivers: 0, lakes: 1 },
    'landlocked',
    new Uint8Array(n * n),
  );
  assert.equal(hydro.lakes.length, 1);
  const expectedLevel = hydro.lakes[0]!.waterLevel;
  assert.ok(
    expectedLevel <= 19.88 + 1e-4 && expectedLevel >= 19.87,
    `outlet cap applied to lake descriptor (7/8 flush below rim 20): ${expectedLevel}`,
  );
  for (let z = 1; z < n - 1; z += 1) {
    for (let x = 1; x < n - 1; x += 1) {
      assert.ok(
        Math.abs(hydro.waterLevel[z * n + x]! - expectedLevel) < 1e-4,
        `lake waterLevel at (${x},${z}) must match ${expectedLevel}, got ${hydro.waterLevel[z * n + x]}`,
      );
    }
  }
};

testSplineRoadsAndThreeBandGrading();
testVoxelBlockRoadPaletteAndZeroRibbonDrawCalls();
testHydrologyContinuityAndLakeTermination();
testUniformTerrainTexelDensityAndScatterQa();
testWideBasinLakeCapUniformity();
console.log('worldroad tests ok');
