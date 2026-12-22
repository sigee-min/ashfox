import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { generateWorldScatter } from '../../src/compiler/world/scatter';
import { resolveScatterDemand } from '../../src/compiler/world/scatterDensity';
import {
  applyCorridorCivilGrading,
  buildCorridorRetainingWalls,
} from '../../src/compiler/world/corridorGrade';
import { stampWorldArchBlocks } from '../../src/export/targets/gltf/world/worldArchBlocks';
import { compileStructureUnits, parseStructureSource } from '../../src';
import { testStructureCatalog } from '../support/look';
import { VOXEL_GI_DIRS6 } from '../../../library/sdk/spec/voxelGi/constants';
import { containRivers } from '../../src/compiler/world/hydrologyProfile';
import {
  getLayerLocal,
  getLayerWorld,
  setVoxelLocal,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { compileShowcaseWorld } from '../support/showworld';
import { columnGridIndex } from '../../src/export/targets/gltf/world/worldColumns';
import { effectiveRoadMask } from '../../src/compiler/world/corridorClearance';
import { resolveRoadColumnTile, roadSurfaceAt } from '../../src/compiler/world/roadSurface';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { emitWorldLeafBlocks } from '../../src/export/targets/gltf/world/worldLeafBlocks';
import {
  createEmptyLeafVolume,
  leafVoxelIndex,
} from '../../src/export/targets/gltf/world/worldLeafVolume';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { parseWorldSource } from '../../src/project/world';
import { assertBridgeAlignmentAndClearance } from '../support/bridgeclearance';
import { TOWN_SRC } from '../support/towns';
import { assertWindingMatchesNormals } from '../support/winding';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import { compileAndAudit } from '../support/worldcivil';

const CITADEL_SRC = `ashfox 1
world stone_citadel {
${VILLAGE_TREE_IMPORTS}
  import "../structures/stone_chapel.ashfox" as stone_chapel;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 65; hydrology { rivers = 0; lakes = false; } }
  region crest { landform = continent; at = (0, 0); radius = 122; elevation = 56; climate = temperate; blend = 24; }
  region crag { landform = ridged_spire; at = (-74, 74); radius = 38; elevation = 94; climate = temperate; blend = 16; }
  settlement high_keep { at = (-28, -14); radius = 48; tier = walled_city; plan = citadel; palette = masonry_slate; fortified = true; buildings { stone_chapel as keep_chapel; thatch_cottage as bailey_house; } }
  settlement watch_gate { at = (64, 24); radius = 14; }
  road keep_causeway { from = high_keep; to = watch_gate; width = 6; max_slope = 0.25; surface = cobble; }
}`;

const FLOOD_BRIDGE_SRC = `ashfox 1
world flood_bridge_probe {
${VILLAGE_TREE_IMPORTS}
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 99; hydrology { rivers = 1; lakes = true; } }
  region ridge { landform = continent; at = (0, 0); radius = 118; elevation = 50; climate = temperate; blend = 22; }
  region spire { landform = ridged_spire; at = (0, -80); radius = 40; elevation = 86; climate = temperate; blend = 16; }
  settlement west_hamlet { at = (-64, -4); tier = hamlet; radius = 22; }
  settlement east_hamlet { at = (64, 4); tier = hamlet; radius = 22; }
  road main_way { from = west_hamlet; to = east_hamlet; width = 5; max_slope = 0.25; surface = cobble; }
  bridge off_axis_arch { on = main_way; at = (0, 16); span = 14; width = 5; style = arch; }
  poi stone_post { asset = town_signpost; at = (-23, 3.5); facing = north; }
}`;

const RIVER_RELOC_SRC = `ashfox 1
world river_civil {
${VILLAGE_TREE_IMPORTS}
  import "../structures/tavern.ashfox" as tavern;
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 77; hydrology { rivers = 4; lakes = false; } }
  region valley_basin { landform = basin; at = (0, 0); radius = 124; elevation = 64; climate = temperate; blend = 24; }
  region frost_spire { landform = ridged_spire; at = (8, -14); radius = 60; elevation = 116; climate = tundra; blend = 18; }
  settlement west_town {
    at = (-68, 56); radius = 26; flatten { falloff_radius = 12; elevation = 7; }
    tier = village; plan = main_street; palette = timber_stone;
    buildings { use river_inn : tavern { offset = (33, 0, -16); facing = south; } }
  }
  settlement east_post { at = (-12, 34); radius = 14; flatten { falloff_radius = 10; } }
  road span_road { from = west_town; through = [(-44, 52)]; to = east_post; width = 5; max_slope = 0.28; surface = cobble; }
}`;

// 1. Town parcels, bridge alignment, and voxel region mesh winding.
const town = compileAndAudit(TOWN_SRC, 'medieval_town.ashfox');
const aldwick = town.settlements.find((it) => it.name === 'aldwick')!;
assert.equal(aldwick.theme?.tag, 'medieval_town');
assert.ok(aldwick.placements.filter((p) => p.alias.startsWith('lot_')).length >= 2);
assertBridgeAlignmentAndClearance(town);
const half = town.source.terrain.size * 0.5;
const reg = buildVoxelRegionMesh(town, -half, -half, town.source.terrain.size, 1);
assert.ok(reg.terrain.positions.length / 12 >= 24);
assertWindingMatchesNormals(reg.terrain, 'arch bridge array uvs');

// 2. Citadel fortification + elevated keep.
const citadel = compileAndAudit(CITADEL_SRC, 'stone_citadel.ashfox');
const keep = citadel.settlements.find((it) => it.name === 'high_keep')!;
assert.ok(
  keep.village?.fortification &&
    keep.village.fortification.towers.length >= 4 &&
    keep.village.fortification.wallSegments.length >= 4,
);

// 3. Bridge routing + flooded abutment hard gate.
const flood = compileAndAudit(FLOOD_BRIDGE_SRC, 'flood_bridge_probe.ashfox');
const br = flood.bridges.find((b) => b.name === 'off_axis_arch')!;
const waterLevel = new Float32Array(flood.heightfield.waterLevel);
const aIdx = worldGridIndex(
  flood.heightfield,
  br.position[0] + br.direction[0] * (br.span * 0.5 + 1.0),
  br.position[2] + br.direction[1] * (br.span * 0.5 + 1.0),
);
waterLevel[aIdx] = flood.heightfield.heights[aIdx]! + 1.5;
const floodGate = evaluateWorldAudit({
  ...flood,
  heightfield: { ...flood.heightfield, waterLevel },
}).hardGates.find((g) => g.id === 'zero_flooded_civil')!;
assert.equal(floodGate.passed, false);

// 4. River crossings bridged & detached building pad fails closed.
const reloc = compileAndAudit(RIVER_RELOC_SRC, 'river_reloc.ashfox');
assertBridgeAlignmentAndClearance(reloc);
assert.ok(reloc.crossings.every((c) => c.bridged));
assert.throws(
  () =>
    compileTestWorld(
      parseWorldSource(
        RIVER_RELOC_SRC.replace('offset = (33, 0, -16)', 'offset = (33, 2, -16)'),
        'river_reloc_lifted.ashfox',
      ),
    ),
  /cell .*detached building pad/,
);

const assertCoherentWind = (
  meshes: readonly { readonly positions: readonly number[]; readonly uv1: readonly number[] }[],
  label: string,
) => {
  const seen = new Map<string, number>();
  const disp = (x: number, y: number, z: number, w: number, t: number) => {
    const gust =
      Math.sin(t + x * 0.29 + z * 0.21 + y * 0.14) *
      (0.68 + 0.32 * Math.sin(t * 0.43 - x * 0.17 + z * 0.26 + y * 0.09));
    const fl = 0.22 * Math.sin(t * 1.85 + x * 0.71 + y * 0.53 - z * 0.61);
    return [(0.82 * gust - 0.57 * fl) * w, 0.12 * fl * w, (0.57 * gust + 0.82 * fl) * w];
  };
  let [minW, maxW, dups] = [1, 0, 0];
  for (const m of meshes)
    for (let i = 0; i < m.positions.length / 3; i += 1) {
      const [x, y, z, w] = [
        m.positions[i * 3]!,
        m.positions[i * 3 + 1]!,
        m.positions[i * 3 + 2]!,
        m.uv1[i * 2 + 1]!,
      ];
      minW = Math.min(minW, w);
      maxW = Math.max(maxW, w);
      const k = `${x},${y},${z}`;
      const prev = seen.get(k);
      if (prev === undefined) seen.set(k, w);
      else {
        dups += 1;
        assert.equal(w, prev, `${label} uv1 mismatch at ${k}`);
        for (const t of [1.0, 2.75]) assert.deepEqual(disp(x, y, z, w, t), disp(x, y, z, prev, t));
      }
    }
  assert.ok(dups > 0 && minW > 0 && maxW > minW, `${label}: dups=${dups} w=[${minW},${maxW}]`);
};

// 5. Canopy foliage emits pure 1 m whole-cell faces matching an independent depth oracle:
// layers 1-2 retained, >=3 culled, unique positive ownership, solid occlusion, cavity, sparse
// pairs, corner split across differing heights, and structure emitter parity.
{
  const fKey = (p: readonly number[], q: number, ox = 0, oy = 0, oz = 0) =>
    `${p[q]! + p[q + 6]! - 2 * ox},${p[q + 1]! + p[q + 7]! - 2 * oy},${p[q + 2]! + p[q + 8]! - 2 * oz}`;
  const oracle = (
    hasL: (x: number, y: number, z: number) => boolean,
    hasS: (x: number, y: number, z: number) => boolean,
    lim: readonly number[],
    o: readonly [number, number, number] = [0, 0, 0],
  ) => {
    const [dist, want, counts] = [new Map<string, number>(), new Set<string>(), [0, 0, 0]];
    const [q, k] = [[] as number[][], (x: number, y: number, z: number) => `${x},${y},${z}`];
    for (let z = lim[4]!; z <= lim[5]!; z += 1)
      for (let x = lim[0]!; x <= lim[1]!; x += 1)
        for (let y = lim[2]!; y <= lim[3]!; y += 1)
          if (
            hasL(x, y, z) &&
            VOXEL_GI_DIRS6.some(
              ([a, b, c]) => !hasL(x + a, y + b, z + c) && !hasS(x + a, y + b, z + c),
            )
          )
            (dist.set(k(x, y, z), 0), q.push([x, y, z]));
    for (let h = 0; h < q.length; h += 1) {
      const [x, y, z] = q[h]! as [number, number, number];
      for (const [a, b, c] of VOXEL_GI_DIRS6) {
        const nk = k(x + a, y + b, z + c);
        if (hasL(x + a, y + b, z + c) && !dist.has(nk))
          (dist.set(nk, dist.get(k(x, y, z))! + 1), q.push([x + a, y + b, z + c]));
      }
    }
    for (const [ck, d] of dist) {
      const [x, y, z] = ck.split(',').map(Number) as [number, number, number];
      for (const [a, b, c] of VOXEL_GI_DIRS6) {
        const [nx, ny, nz] = [x + a, y + b, z + c];
        if (hasS(nx, ny, nz)) continue;
        const fk = `${2 * (x + o[0]) + a + 1},${2 * (y + o[1]) + b + 1},${2 * (z + o[2]) + c + 1}`;
        if (!hasL(nx, ny, nz)) want.add(fk);
        else if (a + b + c > 0)
          ((counts[Math.min(2, Math.min(d, dist.get(k(nx, ny, nz)) ?? 99))]! += 1),
            Math.min(d, dist.get(k(nx, ny, nz)) ?? 99) < 2 && want.add(fk));
      }
    }
    return { want, counts, dist };
  };
  const sc = ensureChunkColumnScratch(null, 324);
  fillChunkColumnScratch(town, -half, -half, 1, 16, sc);
  const vol = buildChunkVoxelVolume(town, sc, -half, -half, 16, 1, 1);
  (vol.layers.fill(0), vol.skyLight.fill(255));
  const lv = createEmptyLeafVolume(vol);
  lv.baseY.fill(vol.minY);
  const putL = (x: number, y: number, z: number) => (
    (lv.cells[leafVoxelIndex(lv, x + 1, y, z + 1)] = 1),
    (lv.count += 1)
  );
  for (let z = 2; z < 9; z += 1)
    for (let x = 2; x < 9; x += 1) for (let y = 2; y < 9; y += 1) putL(x, y, z);
  for (let z = 2; z < 5; z += 1)
    for (let x = 11; x < 14; x += 1)
      for (let y = 2; y < 5; y += 1) if (x !== 12 || y !== 3 || z !== 3) putL(x, y, z);
  (putL(13, 4, 13), putL(14, 4, 13), setVoxelLocal(vol, 1, 5, 5, 0));
  const leaves = emitWorldLeafBlocks(town, vol, lv, 1, undefined)!;
  assert.deepEqual(emitWorldLeafBlocks(town, vol, lv, 1, undefined), leaves);
  const loc = oracle(
    (x, y, z) =>
      x >= 0 && x < 16 && z >= 0 && z < 16 && lv.cells[leafVoxelIndex(lv, x + 1, y, z + 1)]! > 0,
    (x, y, z) => getLayerLocal(vol, x, y, z) >= 0,
    [0, 15, 0, vol.height - 1, 0, 15],
  );
  assert.ok(
    loc.counts.every((c) => c > 0),
    `layers=${loc.counts}`,
  );
  const [got, sum, cnt] = [new Set<string>(), [0, 0, 0], [0, 0, 0]];
  for (let q = 0; q < leaves.positions.length; q += 12) {
    for (let i = 0; i < 12; i += 1)
      assert.equal(leaves.positions[q + i], Math.round(leaves.positions[q + i]!));
    const fk = fKey(leaves.positions, q, vol.originX, vol.minY, vol.originZ);
    (assert.equal(got.has(fk), false, `dup ${fk}`), got.add(fk));
    const [a, b, c] = fk.split(',').map(Number) as [number, number, number];
    const li = Math.min(2, loc.dist.get(`${a >> 1},${b >> 1},${c >> 1}`) ?? 0);
    ((sum[li]! += leaves.colors[(q / 3) * 4]!), (cnt[li]! += 1));
  }
  assert.deepEqual(got, loc.want, 'retained leaf contacts must match depth oracle');
  assert.ok(sum[0]! / cnt[0]! > sum[2]! / cnt[2]! + 0.25, 'depth shading contrast');
  const stSrc = `ashfox 1\nstructure c { size = (6b, 6b, 6b); palette { leaf = oak_leaves; } box { from = (0b, 0b, 0b); to = (5b, 5b, 5b); block = leaf; } }`;
  const stFaces = compileStructureUnits(
    testStructureCatalog,
    'c.ashfox',
    new Map([['c.ashfox', parseStructureSource(stSrc, 'c.ashfox')]]),
    {},
    () => 'c.ashfox',
  )
    .bakedMesh.batches.filter((b) => b.isFoliage)
    .reduce((n, b) => n + b.indices.length / 6, 0);
  const cube6 = (x: number, y: number, z: number) =>
    x >= 0 && x < 6 && y >= 0 && y < 6 && z >= 0 && z < 6;
  assert.equal(stFaces, oracle(cube6, () => false, [0, 5, 0, 5, 0, 5]).want.size);
  // Cross-chunk corner split with differing minY matches the unsplit crown oracle.
  const tiles = [
    [0, 0, 0],
    [1, 0, 2],
    [0, 1, 1],
    [1, 1, 0],
  ].map(([gx, gz, yOff]) => {
    const [ox, oz, s2] = [-half + gx! * 16, -half + gz! * 16, ensureChunkColumnScratch(null, 324)];
    fillChunkColumnScratch(town, ox, oz, 1, 16, s2);
    const v = {
      ...buildChunkVoxelVolume(town, s2, ox, oz, 16, 1, 1),
      minY: vol.minY + yOff!,
      height: 16,
    };
    ((v.layers = new Uint16Array(v.stride ** 2 * 16)),
      (v.skyLight = new Uint8Array(v.stride ** 2 * 16).fill(255)));
    const l = createEmptyLeafVolume(v);
    for (let wz = 13; wz < 19; wz += 1)
      for (let wx = 13; wx < 19; wx += 1)
        for (let wy = 3; wy < 9; wy += 1) {
          const [lx, ly, lz] = [-half + wx - ox, vol.minY + wy - v.minY, -half + wz - oz];
          if (lx >= -1 && lx <= 16 && lz >= -1 && lz <= 16 && ly >= 0 && ly < 16)
            ((l.cells[leafVoxelIndex(l, lx + 1, ly, lz + 1)] = 1),
              (l.baseY[leafVoxelIndex(l, lx + 1, ly, lz + 1)] =
                vol.minY + Math.min(2, Math.max(0, wx - 14))),
              (l.count += 1));
        }
    return { vol: v, lv: l };
  });
  const splitMeshes = tiles.map((t, ti) => {
    const nb = new Array<(typeof tiles)[number] | null>(9).fill(null);
    tiles.forEach(
      (o, j) => j !== ti && (nb[((j >> 1) - (ti >> 1) + 1) * 3 + ((j & 1) - (ti & 1) + 1)] = o),
    );
    return emitWorldLeafBlocks(town, t.vol, t.lv, 1, undefined, nb)!;
  });
  const [mL, mR, splitKeys] = [splitMeshes[0]!, splitMeshes[1]!, new Set<string>()];
  for (const m of splitMeshes)
    for (let q = 0; q < m.positions.length; q += 12) {
      const fk = fKey(m.positions, q);
      (assert.equal(splitKeys.has(fk), false, `dup ${fk}`), splitKeys.add(fk));
    }
  const shifted = oracle(
    (x, y, z) => x >= 13 && x < 19 && y >= 3 && y < 9 && z >= 13 && z < 19,
    () => false,
    [12, 19, 2, 9, 12, 19],
    [-half, vol.minY, -half],
  ).want;
  assert.deepEqual(splitKeys, shifted, 'corner-split crown must match unsplit oracle');
  const vL = tiles[0]!.vol;
  const seamVerts = (m: typeof mL, pred: (i: number) => boolean) =>
    Array.from({ length: m.positions.length / 3 }, (_, i) => i * 3).filter(pred);
  const topN = (m: typeof mL) =>
    seamVerts(
      m,
      (i) =>
        m.positions[i] === -half + 16 && m.normals[i + 1]! > 0.5 && Math.abs(m.normals[i]!) < 0.01,
    )
      .map(
        (i) =>
          `${m.positions[i + 1]},${m.positions[i + 2]}:${m.normals[i]!.toFixed(3)},${m.normals[i + 1]!.toFixed(3)},${m.normals[i + 2]!.toFixed(3)}`,
      )
      .sort();
  assert.ok(
    topN(mL).length > 0 &&
      seamVerts(mL, (i) => mL.positions[i] === -half + 16 && mL.normals[i]! > 0.2).length > 0 &&
      seamVerts(mR, (i) => mR.positions[i] === -half + 16 && mR.normals[i]! < -0.2).length === 0,
  );
  assert.deepEqual(topN(mL), topN(mR));
  (assertCoherentWind(splitMeshes, 'lod0-slope-seam'),
    assertCoherentWind([leaves], 'isolated-crown'));
  const seamTop = vol.minY + 9;
  for (let i = 0; i < mL.positions.length / 3; i += 1)
    if (mL.positions[i * 3] === -half + 16 && mL.positions[i * 3 + 1] === seamTop)
      assert.equal(
        mL.uv1[i * 2 + 1],
        Math.min(1, Math.max(0.25, seamTop - (vol.minY + 2)) / 10) * 0.55,
      );
  for (const f of [2, 4]) {
    const cv = {
      ...vL,
      n: 16 / f,
      stride: 16 / f + 2,
      stepM: f,
      stepY: f,
      height: Math.ceil(vL.height / f),
    };
    const cl = createEmptyLeafVolume(vL);
    for (let z = 0; z < 8; z += 1)
      for (let x = 4; x < 12; x += 1)
        for (let y = 2; y < 10; y += 1) {
          const idx = leafVoxelIndex(cl, x + 1, y, z + 1);
          ((cl.cells[idx] = 1), (cl.baseY[idx] = vL.minY + (x < 8 ? 0 : 2)), (cl.count += 1));
        }
    assertCoherentWind([emitWorldLeafBlocks(town, cv, cl, f, undefined)!], `lod${f}-within-chunk`);
  }
}

// 6. Connected branch crown growth preserves single bark component & grounded flora pins bases.
{
  const variants = town.trees?.english_oak ?? Object.values(town.trees ?? {}).flat();
  assert.ok(variants.length > 0, 'town compiles catalog tree variants');
  const first = variants[0]!;
  assert.ok(first.canopyClearanceM !== null && first.canopyClearanceM >= 2);
  const bSet = new Set<string>();
  const leafCodes = sourceTable(town).leaves.codes;
  for (let i = 0; i < first.cells.length; i += 4)
    if (!leafCodes.has(first.palette[first.cells[i + 3]!]!))
      bSet.add(`${first.cells[i]},${first.cells[i + 1]},${first.cells[i + 2]}`);
  const seen = new Set<string>();
  const start = bSet.values().next().value!;
  seen.add(start);
  const q = [start];
  while (q.length) {
    const [x, y, z] = q.pop()!.split(',').map(Number) as [number, number, number];
    for (let dy = -1; dy <= 1; dy += 1)
      for (let dz = -1; dz <= 1; dz += 1)
        for (let dx = -1; dx <= 1; dx += 1) {
          const nk = `${x + dx},${y + dy},${z + dz}`;
          if (bSet.has(nk) && !seen.has(nk)) (seen.add(nk), q.push(nk));
        }
  }
  assert.equal(seen.size, bSet.size, 'tree woody skeleton stays one connected component');
}

// 7. Area-based scatter determinism under reversed rule order and zero-density controls.
{
  const hf = town.heightfield;
  const runScatter = (scatters: typeof town.source.scatters) =>
    generateWorldScatter(
      {
        biomes: hf.biomeProfiles,
        labels: town.climateOrder,
        climates: hf.climateProfiles,
      } as never,
      { ...town.source, scatters },
      town.settlements,
      town.roads,
      hf.heights,
      hf.normals,
      hf.biomes,
      hf.climates,
      hf.riverMask,
      hf.waterLevel,
      hf.gridSize,
      town.landUse,
      town.caves,
      hf.cavePortalMask,
      Object.keys(town.trees ?? {}),
      town.growth,
      town.pois,
      town.fixtures,
    );
  const forward = runScatter(town.source.scatters);
  const reversed = runScatter([...town.source.scatters].reverse());
  assert.deepEqual(reversed, forward, 'reversed scatter rule order keeps identical placements');
  assert.equal(
    runScatter(town.source.scatters.map((s) => ({ ...s, density: 0 }))).length,
    0,
    'zero density places nothing',
  );
  assert.ok(
    town.scatters.every(
      (inst) => Number.isFinite(inst.position[0]) && Number.isFinite(inst.position[2]),
    ),
  );
  // Small-site demand boundaries: zero, impossible, footprint, hard cap, plateau sizes & reports.
  const dArgs = { requestedDensity: 0.5, minSpacingM: 7, footprintRadiusM: 1.5, hardCap: 50 };
  for (const [area, avail, density, exp] of [
    [0, 10, 0.5, [0, 0]],
    [144, 0, 0.5, [0, 0]],
    [144, 10, 0, [0, 0]],
    [4, 10, 0.9, [0, 0]],
    [64, 10, 0.5, [1, 1]],
    [144, 10, 0.5, [2, 2]],
    [256, 10, 0.5, [3, 3]],
    [576, 10, 0.5, [7, 7]],
    [576, 3, 0.5, [7, 3]],
    [50000, 5000, 0.9, [321, 50]],
  ] as const) {
    const got = resolveScatterDemand({
      ...dArgs,
      eligibleAreaM2: area,
      availablePlacements: avail,
      requestedDensity: density,
    });
    assert.deepEqual(
      [got.requestedCount, got.feasibleCount],
      exp,
      `demand(${area},${avail},${density})`,
    );
  }
  const harbor = compileShowcaseWorld('fantasy_harbor');
  const summitTrees = harbor.scatters.filter((s) => s.position[1] >= 20).length;
  assert.ok(summitTrees >= 4, `fantasy_harbor summit trees collapsed to ${summitTrees}`);
  // Finalized road slopes match terrain column tiles; zero cobble-edge arch, gravel ring, or 1x1 holes.
  const hh = harbor.heightfield;
  const gn = hh.gridSize;
  const slopeBad = (harbor.civilBlocks ?? []).filter((b) => {
    if (b.kind !== 'road_slope') return false;
    const i = columnGridIndex(hh, b.x + 0.5, b.z + 0.5);
    const c = hh.roadSurface[i]!;
    const m = effectiveRoadMask(hh.roadMask, i, roadSurfaceAt(c).slope.edgeMin);
    return b.tile !== resolveRoadColumnTile(hh.roadBindings, m, c, hh.roadTiles?.[i]);
  });
  assert.equal(slopeBad.length, 0);
  const edgeArch = hh.roadMask.filter(
    (m, i) =>
      !hh.roadSurface[i] &&
      m >= 0.36 &&
      m < 0.52 &&
      resolveRoadColumnTile(hh.roadBindings, m, 0) === 'bridge_arch',
  );
  const holes = hh.roadMask.filter(
    (m, i) =>
      m < 0.36 &&
      i > gn &&
      i < gn * (gn - 1) &&
      i % gn > 0 &&
      i % gn < gn - 1 &&
      [i - 1, i + 1, i - gn, i + gn].every((j) => hh.roadMask[j]! >= 0.8),
  );
  assert.deepEqual([edgeArch.length, holes.length], [0, 0]);
  assert.ok(hh.roadSurface.filter((c, i) => c === 2 && hh.roadMask[i]! >= 0.36).length > 500);
  assert.equal(hh.roadSurface.filter((c, i) => c === 3 && hh.roadMask[i]! >= 0.14).length, 0);
  const { masonry, weathered } = hh.roadBindings;
  for (const b of harbor.civilBlocks ?? [])
    if (b.kind === 'foundation') assert.ok(b.tile === masonry || b.tile === weathered, b.tile);
    else if (b.kind === 'quay' || b.kind === 'retaining_wall') assert.equal(b.tile, masonry);
  // No dark_basalt/dirt on alpine_rock/snow_peak, and no shore/submerged dither donation.
  const bId = (id: string) => hh.biomeProfiles.findIndex((p) => p.id === id);
  const [rockB, snowB, shoreB, bedB, oceanB, grassB] = [
    'alpine_rock',
    'snow_peak',
    'beach_sand',
    'riverbed',
    'ocean_floor',
    'temperate_grass',
  ].map(bId);
  const dB = new Uint8Array(hh.biomes);
  for (let z = 124; z <= 132; z++)
    for (let x = 110; x <= 145; x++)
      dB[z * gn + x] = (
        z === 128 ? (x % 2 ? shoreB : rockB) : z === 125 ? bedB : z === 131 ? oceanB : grassB
      )!;
  const probe = {
    ...harbor,
    heightfield: { ...hh, biomes: dB, roadMask: new Float32Array(hh.roadMask.length) },
  };
  const pSc = ensureChunkColumnScratch(null, 1024);
  fillChunkColumnScratch(probe, -24, -8, 1, 32, pSc);
  const pRecs = sourceTable(probe).records;
  for (let ci = 0; ci < 1024; ci++) {
    const t = pRecs[pSc.tiles[ci]!]!.value.tiles[0]!;
    if (pSc.biomes[ci] === rockB || pSc.biomes[ci] === snowB)
      assert.ok(['alpine_rock', 'alpine_cliff', 'snow_top', 'tundra_lichen'].includes(t), t);
    if (pSc.biomes[ci] === grassB) assert.ok(t !== 'beach_sand' && t !== 'riverbed_pebble', t);
  }
  for (const bi of [rockB!, snowB!]) {
    const p = hh.biomeProfiles[bi]!;
    assert.equal(
      p.rules.slice(p.start?.skip ?? 0).some((r) => r.tile === 'dark_basalt' || r.tile === 'dirt'),
      false,
    );
  }
  // Independent LOD0/1/2 chunks across X/Z seams and a 4-chunk corner in opposite build orders.
  const oak = harbor.scatters.find((s) => s.asset.includes('oak')) ?? harbor.scatters[0]!;
  const cornerWorld = (extra: readonly (readonly [number, number, number])[]) => ({
    ...harbor,
    scatters: [
      ...harbor.scatters,
      ...extra.map(([x, y, z]) => ({
        ...oak,
        position: [x, y, z] as const,
        rotationY: 0,
        scale: 1,
      })),
    ],
  });
  const c4Seeds: readonly (readonly [number, number, number])[] = [
    [-65, 22, -65],
    [-63, 24, -65],
    [-65, 23, -63],
    [-63, 25, -63],
  ];
  const quad: readonly (readonly [number, number])[] = [
    [-128, -128],
    [-64, -128],
    [-128, -64],
    [-64, -64],
  ];
  for (const step of [1, 2, 4]) {
    const ds = step === 1 ? undefined : { mode: 'ceilMax' as const, layerM: step, baseStepM: 1 };
    for (const [rev, order] of [
      ['fwd', quad],
      ['rev', [...quad].reverse()],
    ] as const) {
      const wp = cornerWorld(c4Seeds);
      const meshes = order.map(
        ([ox, oz]) =>
          buildVoxelRegionMesh(wp, ox, oz, 64, step, { downsample: ds, lightBake: false }).leaves!,
      );
      assertCoherentWind(meshes, `harbor-lod${step}-${rev}`);
      const owners = new Map<string, number>();
      for (const m of meshes)
        for (const k of new Set(
          Array.from(
            { length: m.positions.length / 3 },
            (_, i) => `${m.positions[i * 3]},${m.positions[i * 3 + 1]},${m.positions[i * 3 + 2]}`,
          ),
        ))
          owners.set(k, (owners.get(k) ?? 0) + 1);
      const [xB, zB, c4] = [
        [...owners].filter(([k, c]) => c >= 2 && k.startsWith('-64,')).length,
        [...owners].filter(([k, c]) => c >= 2 && k.endsWith(',-64')).length,
        [...owners.values()].filter((c) => c === 4).length,
      ];
      assert.ok(xB > 0 && zB > 0 && c4 > 0, `harbor-lod${step}-${rev}: x=${xB} z=${zB} c4=${c4}`);
    }
  }
}

// 8. Settlement-free sloped road retaining thresholds, overlap order, chunk seams & zero damping.
{
  const src = (t: number, d = 0.9) =>
    `ashfox 1\nworld slope_retaining_probe {\n terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 42; hydrology { rivers = 0; lakes = false; } }\n region low { landform = continent; at = (-24, 0); radius = 48; elevation = 10; climate = temperate; blend = 16; ruggedness = 0.35; }\n region high { landform = ridged_spire; at = (24, 0); radius = 36; elevation = 34; climate = temperate; blend = 14; ruggedness = 0.45; }\n road ridge_road { from = (-28, 0); to = (28, 0); width = 4; max_slope = 0.45; surface = cobble; noise_damp = ${d}; smooth_radius = 4; falloff_radius = 6; retaining_threshold = ${t}; edge_blend = quintic; }\n}`;
  const isC = (id?: string) => Boolean(id?.startsWith('corridor:ridge_road:'));
  const [below, above, zero] = [
    [0.5, 0.9],
    [2.0, 0.9],
    [0.1, 0],
  ].map(([t, d]) => compileTestWorld(parseWorldSource(src(t!, d!), `s_${t}_${d}.ashfox`)));
  const bW = (below!.civilBlocks ?? []).filter(
    (b) => b.kind === 'retaining_wall' && isC(b.ownerId),
  );
  const bC = (below!.z3Civil?.terraceWalls ?? []).filter((c) => isC(c.ownerId));
  assert.ok(below!.roads[0]!.retainingWalls!.length > 0 && bC.length > 0 && bW.length >= bC.length);
  assert.equal((above!.roads[0]!.retainingWalls ?? []).length, 0);
  assert.equal((zero!.roads[0]!.retainingWalls ?? []).length, 0);
  assert.equal(below!.navGraph.edges.length, above!.navGraph.edges.length);
  const w0 = bW[0]!;
  const [ox, oz] = [Math.floor(w0.x / 64) * 64, Math.floor(w0.z / 64) * 64];
  const sc = ensureChunkColumnScratch(null, 66 * 66);
  fillChunkColumnScratch(below!, ox, oz, 1, 64, sc);
  const vol = buildChunkVoxelVolume(below!, sc, ox, oz, 64, 1, 1);
  stampWorldArchBlocks(vol, below!);
  assert.equal(getLayerWorld(vol, w0.x, w0.y, w0.z), sourceTable(below!).index(w0.tile));
  assert.ok(
    buildVoxelRegionMesh(below!, ox, oz, 64, 1).terrain.positions.length >
      buildVoxelRegionMesh(above!, ox, oz, 64, 1).terrain.positions.length,
  );
  const g = { gridSize: 33, size: 32, cellSize: 1 };
  const base = Float32Array.from(
    { length: 1089 },
    (_, i) =>
      10 +
      0.1 * (i % 33) +
      (i % 33 === 19 && Math.floor(i / 33) >= 10 && Math.floor(i / 33) <= 22 ? 4 : 0),
  );
  const mask = Float32Array.from(base, (_, i) => (Math.abs((i % 33) - 16) <= 1 ? 0.95 : 0));
  const mk = (id: string, x: number, t = 0.5) => ({
    id,
    width: 2,
    points: [
      [x, 10, -10],
      [x, 10, 10],
    ] as const,
    noiseDamp: 0.9,
    smoothRadius: 3,
    falloffRadius: 6,
    retainingThreshold: t,
  });
  const full = applyCorridorCivilGrading(base, g, mask, [mk('r1', 0)]);
  const maxD = full.retainingEdges.reduce((m, e) => Math.max(m, Math.abs(e.delta)), 0);
  assert.equal(
    applyCorridorCivilGrading(base, g, mask, [mk('r1', 0, maxD)]).retainingEdges.length,
    0,
  );
  assert.ok(
    buildCorridorRetainingWalls(
      applyCorridorCivilGrading(base, g, mask, [mk('r1', 0, maxD - 1e-4)]),
      g,
    ).length > 0,
  );
  const chunk = applyCorridorCivilGrading(base, g, mask, [mk('r1', 0)], {
    chunkBounds: { minGx: 16, maxGx: 24, minGz: 8, maxGz: 24 },
  });
  assert.deepEqual(
    chunk.retainingEdges,
    full.retainingEdges.filter(
      (e) =>
        e.idx % 33 >= 16 &&
        e.idx % 33 <= 24 &&
        Math.floor(e.idx / 33) >= 8 &&
        Math.floor(e.idx / 33) <= 24,
    ),
  );
  const pair = [mk('a', -2), mk('b', 2)];
  assert.deepEqual(
    buildCorridorRetainingWalls(applyCorridorCivilGrading(base, g, mask, [...pair].reverse()), g),
    buildCorridorRetainingWalls(applyCorridorCivilGrading(base, g, mask, pair), g),
  );
  // Locked pad inside riverMask still relays bank cap relaxation without altering the pad itself.
  const [rh, rw, rm, rlp] = [
    new Float32Array(25).fill(10),
    new Float32Array(25).fill(-100),
    new Float32Array(25),
    new Uint8Array(25),
  ];
  for (const x of [1, 2, 3]) ((rm[10 + x] = 0.8), (rw[10 + x] = 9));
  ((rlp[12] = 1), (rh[10] = 5));
  containRivers({
    heights: rh,
    waterLevel: rw,
    riverMask: rm,
    lakeMask: new Uint8Array(25),
    oceanMask: new Uint8Array(25),
    lockedPads: rlp,
    gridSize: 5,
    cellSize: 1,
  });
  assert.deepEqual(
    [Math.round(rw[11]! * 100), rw[12], Math.round(rw[13]! * 100), rh[13]],
    [488, 9, 488, 4],
  );
}

console.log('worldcivil tests ok');
