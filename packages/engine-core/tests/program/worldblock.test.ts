import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SURFACE_CLASSES } from '../../../../packages/library/sdk/spec/surface';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { resolvePropBundle } from '../../src/export/targets/gltf/world/propBundle';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { buildTerrainPbrMaterial } from '../../src/export/targets/gltf/world/terrainMaterial';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  lodColumnHeight,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { columnStrata } from '../../src/export/targets/gltf/world/worldRisers';
import { STRATA_MID_DEPTH } from '../../src/export/targets/gltf/world/worldSurfaceTable';
import { parseWorldSource } from '../../src/project/world';
import { propRoles, terrainStrata, terrainTiles, testLayer, testSlotCount } from '../support/atlas';
import { compileWithStdLook, testSurfaceCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { compileTestModels } from '../support/propbundle';
import { NATURAL_PROP_IMPORTS, compileTerrain, compileTestWorld } from '../support/world';
import { blockMapping, closure, frameViolations } from './blockgates';
import {
  chunkTerrainMesh,
  countColorPrimitives,
  decodePrimitive,
  parseGlb,
  triangleRect,
  type BlockMesh,
} from './blockglb';
import {
  borderFaces,
  seamHoles,
  seamTVertices,
  seamWallOverlap,
  type ChunkBorder,
} from './blockseam';

const LODS = [0, 1, 2] as const;
const RECORDED = {
  lodVertices: [134648, 32524, 8900],
  lodTriangles: [67324, 16262, 4450],
  g3NonManifoldEdges: 1483,
  g4CoarseSameLodWallOverlapM2: [304, 1056],
} as const;

const ratchet = (name: string, actual: number, recorded: number) => {
  assert.ok(actual <= recorded, `${name} regressed: ${actual} > ${recorded}`);
  assert.equal(actual, recorded, `${name} improved to ${actual}: lower RECORDED`);
};
const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

interface ChunkLods {
  readonly cx: number;
  readonly cz: number;
  readonly bounds: readonly [number, number, number, number];
  readonly lods: readonly BlockMesh[];
}

const decodeChunks = (product: WorldProduct, glbs: readonly Uint8Array[]): ChunkLods[] => {
  const hf = product.heightfield,
    half = hf.size * 0.5,
    out: ChunkLods[] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const [x0, z0] = [-half + cx * hf.chunkSize, -half + cz * hf.chunkSize];
      out.push({
        cx,
        cz,
        bounds: [x0, z0, x0 + hf.chunkSize, z0 + hf.chunkSize],
        lods: LODS.map((l) => chunkTerrainMesh(glbs[cz * hf.chunksPerAxis + cx]!, cx, cz, l)),
      });
    }
  }
  return out;
};

const chunkBorders = (product: WorldProduct, chunks: readonly ChunkLods[]) => {
  const k = product.heightfield.chunksPerAxis,
    at = (cx: number, cz: number) => chunks[cz * k + cx]!;
  const out: { a: ChunkLods; b: ChunkLods; border: ChunkBorder }[] = [];
  for (const c of chunks) {
    const [x0, z0, x1, z1] = c.bounds;
    if (c.cx + 1 < k)
      out.push({ a: c, b: at(c.cx + 1, c.cz), border: { axis: 0, plane: x1, lo: z0, hi: z1 } });
    if (c.cz + 1 < k)
      out.push({ a: c, b: at(c.cx, c.cz + 1), border: { axis: 2, plane: z1, lo: x0, hi: x1 } });
  }
  return out;
};

const topCells = (mesh: BlockMesh, pick: (a: number, b: number) => number): Map<string, number> => {
  const out = new Map<string, number>();
  for (let t = 0; t < mesh.indices.length / 3; t += 1) {
    const r = triangleRect(mesh, t);
    if (!r || !r.up) continue;
    for (let x = Math.round(r.min[0]); x < Math.round(r.max[0]); x += 1) {
      for (let z = Math.round(r.min[2]); z < Math.round(r.max[2]); z += 1) {
        const k = `${x},${z}`,
          prev = out.get(k);
        out.set(k, prev === undefined ? r.plane : pick(prev, r.plane));
      }
    }
  }
  return out;
};

// 1. Static terrain strata, surface layers, prop bundle & greedy UV transform
{
  const table = sourceTable(testSurfaceCatalog),
    layers = table.layers;
  assert.deepEqual(Object.keys(terrainStrata).sort(), [...terrainTiles].sort());
  assert.equal(STRATA_MID_DEPTH, 3);
  for (let slot = 0; slot < testSlotCount; slot++) {
    const [mid, deep] = columnStrata(table, slot);
    assert.ok(table.index(table.id(mid)) === mid && table.index(table.id(deep)) === deep);
    if (table.flags[slot]!.architecture) assert.deepEqual([mid, deep], [slot, slot]);
  }
  assert.throws(() => columnStrata(table, testSlotCount), /Unknown surface slot/);
  for (const tile of terrainTiles) {
    const { midLayer, deepLayer, topCap } = terrainStrata[tile]!;
    assert.deepEqual(columnStrata(table, testLayer(tile)), [
      testLayer(midLayer),
      testLayer(deepLayer),
    ]);
    assert.ok(!tile.endsWith('_lip') && topCap === tile, tile);
  }
  assert.ok(
    terrainStrata.beach_sand!.midLayer === 'beach_sand' &&
      terrainStrata.terracotta!.midLayer === 'terracotta' &&
      !(propRoles as readonly string[]).includes('prop_bark_top'),
  );
  assert.ok(
    resolvePropBundle(
      'village_bench',
      new Map([
        ['village_bench', compileTestModels(['village_bench']).get('village_bench')!.model],
      ]),
    ).solid.positions.length > 0,
  );
  assert.ok(
    (
      buildTerrainPbrMaterial(testSurfaceCatalog, 1).extras as {
        ashfoxTerrainArray: { layerCount: number };
      }
    ).ashfoxTerrainArray.layerCount > 0,
  );

  assert.ok(layers.length === testSlotCount && Object.isFrozen(layers));
  for (const l of layers)
    assert.ok(
      Object.isFrozen(l) &&
        l.weatheringClass === SURFACE_CLASSES[l.surfaceClass].weatheringClass &&
        l.connectClass >= 0 &&
        l.connectClass <= 15 &&
        l.borderLayer >= -1 &&
        l.borderLayer < layers.length,
    );
  for (const tile of [
    'arch_oak_planks',
    'arch_spruce_planks',
    'arch_dark_oak_planks',
    'prop_wood_plank',
    'bridge_timber',
    'arch_glass',
    'arch_window_glow',
    'arch_neon_cyan',
    'arch_corrugated_steel',
    'asphalt_lane_dashed',
    'asphalt_crosswalk',
    'grass_side',
    'alpine_cliff_b',
  ]) {
    assert.equal(layers[testLayer(tile)]?.variation, 'none', tile);
  }
  assert.equal(layers[testLayer('asphalt_road')]?.borderLayer, testLayer('curb_stone'));
  assert.deepEqual(
    [
      layers[testLayer('grass_top_tropical')]?.surfaceClass,
      layers[testLayer('terracotta')]?.surfaceClass,
      layers[testLayer('arch_terracotta')]?.surfaceClass,
    ],
    ['foliage', 'soil', 'ceramic_tile'],
  );

  const flat = compileTerrain(
    parseWorldSource(
      'ashfox 1\nworld greedy_uv_tx { terrain { size = 64u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } } region pad { landform = continent; at = (0, 0); radius = 128; elevation = 8; climate = temperate; blend = 0; } }',
      'greedy_uv_tx.ashfox',
    ),
  );
  const bytes = buildWorldGltfBundle(flat).chunks[0]!.glbBytes,
    parsed = parseGlb(bytes);
  const decoded = decodePrimitive(
    parsed.doc,
    parsed.bin,
    parsed.doc.nodes.find((n) => n.mesh === 0)!,
    0,
  );
  let maxU = 0,
    maxV = 0;
  for (let i = 0; i < decoded.uvs.length; i += 2) {
    maxU = Math.max(maxU, decoded.uvs[i]!);
    maxV = Math.max(maxV, decoded.uvs[i + 1]!);
  }
  assert.ok(maxU >= 16 && maxV >= 16);
  const gltf = JSON.parse(
    new TextDecoder().decode(
      bytes.subarray(
        20,
        20 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true),
      ),
    ),
  ) as {
    materials: {
      extras?: { ashfoxTerrainArray?: { uvScale: number } };
      pbrMetallicRoughness?: {
        baseColorTexture?: {
          extensions?: { KHR_texture_transform?: { scale?: readonly number[] } };
        };
      };
      occlusionTexture?: { extensions?: { KHR_texture_transform?: unknown } };
    }[];
    accessors: { componentType: number }[];
  };
  assert.equal(
    gltf.accessors[parsed.doc.meshes[0]!.primitives[0]!.attributes.TEXCOORD_0!]?.componentType,
    5123,
  );
  const mat = gltf.materials[parsed.doc.meshes[0]!.primitives[0]!.material!]!;
  assert.equal(
    (parsed.doc.materials ?? []).filter((m) => (m.name ?? '').startsWith('world_voxel_terrain_pbr'))
      .length,
    1,
  );
  assert.deepEqual(
    mat.pbrMetallicRoughness?.baseColorTexture?.extensions?.KHR_texture_transform?.scale,
    [0, 0],
  );
  assert.deepEqual(
    [
      mat.extras?.ashfoxTerrainArray?.uvScale,
      mat.occlusionTexture?.extensions?.KHR_texture_transform,
    ],
    [1 / 256, undefined],
  );
}

// 2. Block-grid gates G1-G6 (64m chunks) + G4 odd-step (50m chunks)
const worldSource = (sunEl: string, sunAz: string) => `ashfox 1
world block_grid {
${NATURAL_PROP_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; streaming = true; sea_level = -40; ocean_floor = -60; seed = 12; hydrology { rivers = 0; lakes = false; } }
  look { preset = sunlit_voxel; sun_elevation = ${sunEl}; sun_azimuth = ${sunAz}; }
  region meadow { landform = continent; at = (-20, 10); radius = 120; elevation = 12; climate = temperate; blend = 20; }
  region crag { landform = ridged_spire; at = (34, -30); radius = 34; elevation = 46; climate = tundra; blend = 12; }
  road lane { from = (-60, 40); through = [(-10, 4), (20, 20)]; to = (60, 50); width = 5; max_slope = 0.3; surface = dirt; }
  road causeway { from = (-60, -50); to = (10, -10); width = 4; max_slope = 0.3; surface = cobble; }
  scatter rocks { asset = granite_boulder; biome = [tundra, alpine_rock]; density = 0.05; min_spacing = 10; avoid = [roads]; }
}`;

registerTest(
  (async () => {
    const product = compileTestWorld(
      parseWorldSource(worldSource('40deg', '135deg'), 'block_grid.ashfox'),
    );
    assert.ok(
      product.heightfield.chunksPerAxis === 2 &&
        product.scatters.length === 6 &&
        product.caves.length + product.bridges.length === 0,
    );

    // Tile coverage & merge-key tile parity
    const hf = product.heightfield,
      tiles = new Set<number>();
    let scratch: ReturnType<typeof ensureChunkColumnScratch> | null = null;
    for (const step of [1, 2, 4]) {
      const n = hf.chunkSize / step;
      for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
        for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
          scratch = ensureChunkColumnScratch(scratch, n * n);
          fillChunkColumnScratch(
            product,
            -hf.size / 2 + cx * hf.chunkSize,
            -hf.size / 2 + cz * hf.chunkSize,
            step,
            n,
            scratch,
          );
          const byKey = new Map<number, number>();
          for (let i = 0; i < n * n; i += 1) {
            if (step === 1) tiles.add(scratch.tiles[i]!);
            const prev = byKey.get(scratch.keys[i]!);
            assert.ok(prev === undefined || prev === scratch.tiles[i]);
            byKey.set(scratch.keys[i]!, scratch.tiles[i]!);
          }
        }
      }
    }
    for (const name of [
      'grass_top',
      'moss',
      'snow_top',
      'alpine_rock',
      'beach_sand',
      'cobble_road',
      'riverbed_pebble',
      'tundra_lichen',
      'dirt',
      'dirt_path',
    ])
      assert.ok(tiles.has(testLayer(name)), name);

    const bundle = buildWorldGltfBundle(product);
    const chunks = decodeChunks(
      product,
      bundle.chunks.map((c) => c.glbBytes),
    );

    for (const lod of LODS) {
      let verts = 0,
        tris = 0,
        violations = 0;
      for (const c of chunks) {
        const m = c.lods[lod]!;
        verts += m.positions.length / 3;
        tris += m.indices.length / 3;
        violations += frameViolations(m);
        if (lod === 0) assert.ok(m.positions.length / 3 <= 65535);
      }
      assert.equal(violations, 0);
      ratchet(`LOD${lod} vertices`, verts, RECORDED.lodVertices[lod]!);
      ratchet(`LOD${lod} triangles`, tris, RECORDED.lodTriangles[lod]!);
    }
    const audit = evaluateWorldAudit(product, bundle);
    assert.ok(audit.hardGates.find((g) => g.id === 'chunk_vertex_budget')?.passed);
    assert.equal(
      audit.metrics.maxChunkLod0Vertices,
      Math.max(...chunks.map((c) => c.lods[0]!.positions.length / 3)),
    );
    bundle.chunks.forEach((c, i) =>
      assert.deepEqual(
        c.lodVertices,
        LODS.map((l) => chunks[i]!.lods[l]!.positions.length / 3),
      ),
    );

    // G1 & G3
    const g1 = {
      nonQuads: 0,
      nonGridFaces: 0,
      uvOffSlot: 0,
      tileMismatchCells: 0,
      sideTileMismatch: 0,
    };
    const g3 = { tVertices: 0, nonManifoldEdges: 0, openEdgeM: 0 };
    const seen = new Set<string>();
    for (const c of chunks) {
      const m = blockMapping(product, c.lods[0]!, bundle.surfaceIds, seen),
        cl = closure(c.lods[0]!, c.bounds);
      for (const k of Object.keys(g1) as (keyof typeof g1)[]) g1[k] += m[k];
      for (const k of Object.keys(g3) as (keyof typeof g3)[]) g3[k] += cl[k];
    }
    for (const k of Object.keys(g1) as (keyof typeof g1)[]) assert.equal(g1[k], 0, k);
    for (const tile of ['dirt', 'alpine_cliff', 'grass_side'] as const)
      assert.ok(seen.has(`side:${testLayer(tile)}`));
    assert.equal(g3.openEdgeM, 0);
    ratchet('G3 nonManifoldEdges', g3.nonManifoldEdges, RECORDED.g3NonManifoldEdges);

    // G4 seams
    const holes = new Map<string, number>(),
      seamTv = [0, 0, 0],
      overlap = [0, 0, 0];
    for (const { a, b, border } of chunkBorders(product, chunks)) {
      for (const la of LODS) {
        overlap[la] =
          overlap[la]! +
          seamWallOverlap(
            borderFaces(a.lods[la]!, border),
            borderFaces(b.lods[la]!, border),
            border,
          );
        for (const lb of LODS)
          holes.set(
            `${la}|${lb}`,
            (holes.get(`${la}|${lb}`) ?? 0) +
              seamHoles(borderFaces(a.lods[la]!, border), borderFaces(b.lods[lb]!, border), border)
                .holeM,
          );
        seamTv[la] = seamTv[la]! + seamTVertices(a.lods[la]!, b.lods[la]!, border);
      }
    }
    for (const [k, holeM] of holes) assert.equal(holeM, 0, k);
    for (const lod of LODS) assert.ok(seamTv[lod]! >= 0);
    assert.equal(Math.round(overlap[0]!), 0);
    for (const lod of [1, 2] as const)
      ratchet(
        `G4 LOD${lod} overlap`,
        Math.round(overlap[lod]!),
        RECORDED.g4CoarseSameLodWallOverlapM2[lod - 1]!,
      );

    // Pyramid order
    const lod0 = new Map<string, number>();
    for (const c of chunks) for (const [k, h] of topCells(c.lods[0]!, Math.min)) lod0.set(k, h);
    for (const lod of [1, 2] as const) {
      let below = 0;
      for (const c of chunks)
        for (const [k, h] of topCells(c.lods[lod]!, Math.max)) {
          const [x, z] = k.split(',').map(Number) as [number, number];
          if (h < lodColumnHeight(hf, x + 0.5, z + 0.5, 1) - 5e-3) below += 1;
        }
      assert.equal(below, 0);
    }
    const { doc, bin } = parseGlb(bundle.horizonGlbBytes);
    let above = 0,
      covered = 0;
    for (const node of doc.nodes) {
      if (node.mesh === undefined) continue;
      doc.meshes[node.mesh]!.primitives.forEach((prim, i) => {
        if (doc.materials?.[prim.material ?? -1]?.name === 'world_water') return;
        for (const [k, h] of topCells(decodePrimitive(doc, bin, node, i), Math.min)) {
          const base = lod0.get(k);
          if (base === undefined) continue;
          covered += 1;
          if (h > base + 0.08) above += 1;
        }
      });
    }
    assert.ok(covered > 0 && above === 0);

    // G6 no baked light
    const variant = buildWorldGltfBundle(
      compileTestWorld(parseWorldSource(worldSource('12deg', '300deg'), 'block_grid.ashfox')),
    );
    assert.equal(variant.chunks.length, bundle.chunks.length);
    assert.equal(sha256(bundle.horizonGlbBytes), sha256(variant.horizonGlbBytes));
    assert.equal(countColorPrimitives(bundle.horizonGlbBytes), 0);
    for (let i = 0; i < bundle.chunks.length; i += 1) {
      const c = bundle.chunks[i]!;
      assert.equal(sha256(c.glbBytes), sha256(variant.chunks[i]!.glbBytes));
      for (const lod of LODS)
        assert.equal(chunkTerrainMesh(c.glbBytes, c.cx, c.cz, lod).hasColor, false);
    }

    // G4 on odd-step (50m) chunks
    const oddProd = compileWithStdLook(
      parseWorldSource(
        'ashfox 1\nworld odd_step { terrain { size = 100u; chunk_size = 50u; streaming = true; sea_level = -40; ocean_floor = -60; seed = 12; hydrology { rivers = 0; lakes = false; } } look { preset = sunlit_voxel; sun_elevation = 40deg; sun_azimuth = 135deg; } region meadow { landform = continent; at = (-10, 5); radius = 80; elevation = 12; climate = temperate; blend = 20; } region crag { landform = ridged_spire; at = (8, -6); radius = 30; elevation = 50; climate = tundra; blend = 12; } }',
        'odd_step.ashfox',
      ),
    );
    assert.equal(oddProd.heightfield.chunkSize % 4, 2);
    const oddChunks = decodeChunks(
      oddProd,
      buildWorldGltfBundle(oddProd).chunks.map((c) => c.glbBytes),
    );
    let pairs = 0;
    for (const { a, b, border } of chunkBorders(oddProd, oddChunks)) {
      for (const la of LODS)
        for (const lb of LODS) {
          assert.equal(
            seamHoles(borderFaces(a.lods[la]!, border), borderFaces(b.lods[lb]!, border), border)
              .holeM,
            0,
          );
          pairs += 1;
        }
    }
    assert.equal(pairs, 36);
  })(),
);
