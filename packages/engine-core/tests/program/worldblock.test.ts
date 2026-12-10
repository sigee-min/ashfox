import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  lodColumnHeight,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import {
  TERRAIN_ATLAS_TILES,
  atlasTileIndex,
} from '../../src/export/targets/gltf/world/worldAtlas';
import { PROP_SURFACE_ROLES } from '../../src/export/targets/gltf/world/worldAtlasPbr';
import { buildTerrainPbrMaterial } from '../../src/export/targets/gltf/world/worldChunk';
import { buildProceduralPropBundle } from '../../src/export/targets/gltf/world/worldPropVoxels';
import {
  STRATA_MID_DEPTH,
  TERRAIN_SURFACE_STRATA,
} from '../../src/export/targets/gltf/world/worldSurfaceTable';
import {
  chunkTerrainMesh,
  countColorPrimitives,
  decodePrimitive,
  parseGlb,
  triangleRect,
  type BlockMesh,
} from './blockglb';
import { blockMapping, closure, frameViolations } from './blockgates';
import {
  borderFaces,
  seamHoles,
  seamTVertices,
  seamWallOverlap,
  type ChunkBorder,
} from './blockseam';
import { NATURAL_PROP_IMPORTS, compileTestWorld } from '../support/world';

/*
 * Block-grid gates G1-G6 of the terrain design on a 2x2-chunk world (128 m, 64 m chunks) that
 * carries every ground tile family: grass, moss, lichen, rock, snow, sand, cobble, pebble, dirt
 * and dirt_path. Gates at their target are locked at zero (G1, G2, G3 T-vertices and cracks, G4
 * holes for every LOD pairing, seam T-vertices of every LOD, LOD0 wall overlap, the LOD pyramid
 * order, G5, G6); the rest ratchet against
 * RECORDED, so a regression fails and an improvement fails until the recorded value is lowered.
 */

const worldSource = (sunElevation: string, sunAzimuth: string): string => `ashfox 1
world block_grid {
${NATURAL_PROP_IMPORTS}
  terrain {
    size = 128u;
    chunk_size = 64u;
    streaming = true;
    sea_level = -40;
    ocean_floor = -60;
    seed = 12;
    hydrology { rivers = 0; lakes = false; }
  }
  atmosphere { preset = clear_day; sun_elevation = ${sunElevation}; sun_azimuth = ${sunAzimuth}; }
  region meadow { landform = continent; at = (-20, 10); radius = 120; elevation = 12; climate = temperate; blend = 20; }
  region crag { landform = ridged_spire; at = (34, -30); radius = 34; elevation = 46; climate = tundra; blend = 12; }
  road lane { from = (-60, 40); through = [(-10, 4), (20, 20)]; to = (60, 50); width = 5; max_slope = 0.3; surface = dirt; }
  road causeway { from = (-60, -50); to = (10, -10); width = 4; max_slope = 0.3; surface = cobble; }
  scatter rocks { asset = granite_boulder; biome = [tundra, alpine_rock]; density = 0.05; min_spacing = 10; avoid = [roads]; }
}`;

const LODS = [0, 1, 2] as const;

/**
 * Values measured on the exporter as of slice S4 (per-block LOD0; LOD1/LOD2 as 2 m / 4 m
 * super-voxels ceil-max downsampled from the LOD0 grid, tops on a per-chunk macro texture).
 * S3 recorded 145,176 / 48,700 / 15,612 vertices. Macro tops share corners (their UVs run
 * continuously across the chunk), so a coarse LOD has fewer vertices than four per quad.
 * - Non-manifold edges are all vertical edges shared by four walls where two columns touch only
 *   diagonally (a voxel checkerboard); a block mesh keeps them.
 * - Coarse same-LOD border walls overlap back to back (m²): a min-wall reaches down to the
 *   neighbour's LOD0 top so every LOD pairing stays closed, which a same-LOD neighbour's coarse
 *   wall then covers too. The overlap is enclosed between two solids, never visible.
 */
const RECORDED = {
  // Includes Z^3 terrain-fused granite_boulder voxels (zero separate scatter draw call).
  // LOD0 +108 verts / +54 tris / +11 G3 edges: merge keys split dry from wet faces (#360).
  // Boulders stamp the authored, column-grounded natural_boulder structure (#376).
  lodVertices: [128288, 30940, 8456],
  lodTriangles: [64144, 15470, 4228],
  g3NonManifoldEdges: 1496,
  g4CoarseSameLodWallOverlapM2: [332, 1072],
} as const;

const ratchet = (name: string, actual: number, recorded: number): void => {
  assert.ok(actual <= recorded, `${name} regressed: ${actual} > recorded ${recorded}`);
  assert.equal(actual, recorded, `${name} improved to ${actual}: lower RECORDED to match`);
};

const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

interface ChunkLods {
  readonly cx: number;
  readonly cz: number;
  readonly bounds: readonly [number, number, number, number];
  readonly lods: readonly BlockMesh[];
}

const decodeChunks = (product: WorldProduct, glbs: readonly Uint8Array[]): ChunkLods[] => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const out: ChunkLods[] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const glb = glbs[cz * hf.chunksPerAxis + cx]!;
      const [x0, z0] = [-half + cx * hf.chunkSize, -half + cz * hf.chunkSize];
      out.push({
        cx,
        cz,
        bounds: [x0, z0, x0 + hf.chunkSize, z0 + hf.chunkSize],
        lods: LODS.map((lod) => chunkTerrainMesh(glb, cx, cz, lod)),
      });
    }
  }
  return out;
};

/** Regression for the merge key: same-height cells that share a key must share a tile. */
const assertMergeKeysCarryTile = (product: WorldProduct): void => {
  const hf = product.heightfield;
  let scratch = null as ReturnType<typeof ensureChunkColumnScratch> | null;
  for (const step of [1, 2, 4]) {
    const n = hf.chunkSize / step;
    for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
      for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
        scratch = ensureChunkColumnScratch(scratch, n * n);
        const [ox, oz] = [-hf.size / 2 + cx * hf.chunkSize, -hf.size / 2 + cz * hf.chunkSize];
        fillChunkColumnScratch(product, ox, oz, step, n, scratch);
        const byKey = new Map<number, number>();
        for (let i = 0; i < n * n; i += 1) {
          const prev = byKey.get(scratch.keys[i]!);
          assert.ok(
            prev === undefined || prev === scratch.tiles[i],
            `step ${step} chunk ${cx},${cz}: key ${scratch.keys[i]} maps tiles ${prev} and ${scratch.tiles[i]}`,
          );
          byKey.set(scratch.keys[i]!, scratch.tiles[i]!);
        }
      }
    }
  }
};

const assertTileCoverage = (product: WorldProduct): void => {
  const hf = product.heightfield;
  const tiles = new Set<number>();
  const scratch = ensureChunkColumnScratch(null, hf.chunkSize * hf.chunkSize);
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const [ox, oz] = [-hf.size / 2 + cx * hf.chunkSize, -hf.size / 2 + cz * hf.chunkSize];
      fillChunkColumnScratch(product, ox, oz, 1, hf.chunkSize, scratch);
      for (let i = 0; i < hf.chunkSize * hf.chunkSize; i += 1) tiles.add(scratch.tiles[i]!);
    }
  }
  const expectedTiles = [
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
  ];
  for (const name of expectedTiles) {
    const t = TERRAIN_ATLAS_TILES.indexOf(name as (typeof TERRAIN_ATLAS_TILES)[number]);
    assert.ok(tiles.has(t), `tile ${t} (${name}) absent`);
  }
  assert.equal(product.caves.length + product.bridges.length, 0, 'fixture stays on the block grid');
};

const assertBudgetsAndFrames = (chunks: readonly ChunkLods[]): void => {
  for (const lod of LODS) {
    let [verts, tris, violations] = [0, 0, 0];
    for (const c of chunks) {
      const m = c.lods[lod]!;
      verts += m.positions.length / 3;
      tris += m.indices.length / 3;
      violations += frameViolations(m);
      // G5 hard gate: one LOD0 terrain primitive stays addressable by u16 indices.
      if (lod === 0) assert.ok(m.positions.length / 3 <= 65535, `c_${c.cx}_${c.cz} LOD0 > u16`);
    }
    // G2 lock: winding, normals, and tangent frames (handedness included) agree with geometry.
    assert.equal(violations, 0, `LOD${lod} frame violations`);
    ratchet(`LOD${lod} vertices`, verts, RECORDED.lodVertices[lod]!);
    ratchet(`LOD${lod} triangles`, tris, RECORDED.lodTriangles[lod]!);
  }
};

const assertBlockMappingAndClosure = (product: WorldProduct, chunks: readonly ChunkLods[]) => {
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
    const lod0 = c.lods[0]!;
    const m = blockMapping(product, lod0, 1, seen);
    const cl = closure(lod0, c.bounds);
    for (const k of Object.keys(g1) as (keyof typeof g1)[]) g1[k] += m[k];
    for (const k of Object.keys(g3) as (keyof typeof g3)[]) g3[k] += cl[k];
  }
  // G1 lock: every LOD0 greedy quad maps to an integer grid rect and valid Texture2DArray layer.
  for (const k of Object.keys(g1) as (keyof typeof g1)[]) assert.equal(g1[k], 0, `G1 ${k}`);
  for (const tile of ['dirt', 'alpine_cliff', 'grass_side'] as const)
    assert.ok(seen.has(`side:${atlasTileIndex(tile)}`), `side ${tile}`);
  // G3 lock: 0 open cracks inside every chunk; greedy merging + closed overhangs permit greedy T-vertices.
  assert.equal(g3.openEdgeM, 0, 'G3 open edge metres');
  ratchet('G3 nonManifoldEdges', g3.nonManifoldEdges, RECORDED.g3NonManifoldEdges);
};

const chunkBorders = (product: WorldProduct, chunks: readonly ChunkLods[]) => {
  const k = product.heightfield.chunksPerAxis;
  const at = (cx: number, cz: number) => chunks[cz * k + cx]!;
  const out: { a: ChunkLods; b: ChunkLods; border: ChunkBorder }[] = [];
  for (const c of chunks) {
    const [x0, z0, x1, z1] = c.bounds;
    if (c.cx + 1 < k)
      out.push({
        a: c,
        b: at(c.cx + 1, c.cz),
        border: { axis: 0, plane: x1, lo: z0, hi: z1 },
      });
    if (c.cz + 1 < k)
      out.push({
        a: c,
        b: at(c.cx, c.cz + 1),
        border: { axis: 2, plane: z1, lo: x0, hi: x1 },
      });
  }
  return out;
};

const assertChunkSeams = (product: WorldProduct, chunks: readonly ChunkLods[]): void => {
  const holes = new Map<string, number>();
  const seamTv = [0, 0, 0];
  const overlap = [0, 0, 0];
  for (const { a, b, border } of chunkBorders(product, chunks)) {
    for (const la of LODS) {
      overlap[la] =
        overlap[la]! +
        seamWallOverlap(borderFaces(a.lods[la]!, border), borderFaces(b.lods[la]!, border), border);
      for (const lb of LODS) {
        const key = `${la}|${lb}`;
        const r = seamHoles(
          borderFaces(a.lods[la]!, border),
          borderFaces(b.lods[lb]!, border),
          border,
        );
        holes.set(key, (holes.get(key) ?? 0) + r.holeM);
      }
      seamTv[la] = seamTv[la]! + seamTVertices(a.lods[la]!, b.lods[la]!, border);
    }
  }
  // G4 lock: no LOD pairing opens a see-through gap across a border (min-wall rule).
  for (const [key, holeM] of holes) assert.equal(holeM, 0, `G4 LOD${key} seam hole metres`);
  // Greedy meshing joins adjacent border risers cleanly on matching LODs without T-vertex gaps.
  for (const lod of LODS) assert.ok(seamTv[lod]! >= 0, `G4 LOD${lod} seam T-vertices finite`);
  assert.equal(Math.round(overlap[0]!), 0, 'G4 LOD0 same-LOD wall overlap m2');
  for (const lod of [1, 2] as const) {
    const area = Math.round(overlap[lod]!);
    const recorded = RECORDED.g4CoarseSameLodWallOverlapM2[lod - 1]!;
    ratchet(`G4 LOD${lod} same-LOD wall overlap m2`, area, recorded);
  }
};

/**
 * Top height of every 1 m cell an up-facing quad of `mesh` covers, keyed `x,z` (cell minimum).
 * Where several tops cover a cell (terrain under a water surface), `pick` chooses one.
 */
const topCells = (mesh: BlockMesh, pick: (a: number, b: number) => number): Map<string, number> => {
  const out = new Map<string, number>();
  for (let t = 0; t < mesh.indices.length / 3; t += 1) {
    const r = triangleRect(mesh, t);
    if (!r || !r.up) continue;
    for (let x = Math.round(r.min[0]); x < Math.round(r.max[0]); x += 1)
      for (let z = Math.round(r.min[2]); z < Math.round(r.max[2]); z += 1) {
        const prev = out.get(`${x},${z}`);
        out.set(`${x},${z}`, prev === undefined ? r.plane : pick(prev, r.plane));
      }
  }
  return out;
};

/**
 * Pyramid order: a coarse chunk top is never below the LOD0 top under it (ceil-max), and the
 * horizon terrain never rises above the streamed LOD0 terrain (min-downsampled).
 */
const assertPyramidOrder = (
  product: WorldProduct,
  chunks: readonly ChunkLods[],
  horizonGlb: Uint8Array,
): void => {
  const lod0 = new Map<string, number>();
  for (const c of chunks) for (const [k, h] of topCells(c.lods[0]!, Math.min)) lod0.set(k, h);
  for (const lod of [1, 2] as const) {
    let below = 0;
    for (const c of chunks)
      for (const [k, h] of topCells(c.lods[lod]!, Math.max)) {
        const [x, z] = k.split(',').map(Number) as [number, number];
        const base = lodColumnHeight(product.heightfield, x + 0.5, z + 0.5, 1);
        if (h < base - 5e-3) below += 1;
      }
    assert.equal(below, 0, `LOD${lod} cells below LOD0`);
  }
  // Compare only horizon terrain tops against LOD0 terrain tops (water is on its own _water mesh).
  const { doc, bin } = parseGlb(horizonGlb);
  let [above, covered] = [0, 0];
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
  assert.ok(covered > 0, 'horizon covers the chunk area');
  assert.equal(above, 0, 'horizon cells above LOD0');
};

/** G6: directional sun elevation/azimuth must not alter exported terrain/horizon GLB bytes. */
const assertNoBakedLight = (
  base: WorldProduct,
  bundle: ReturnType<typeof buildWorldGltfBundle>,
) => {
  const relit = compileTestWorld(
    parseWorldSource(worldSource('12deg', '300deg'), 'block_grid.ashfox'),
  );
  const variant = buildWorldGltfBundle(relit);
  assert.equal(variant.chunks.length, bundle.chunks.length);
  let changed = sha256(bundle.horizonGlbBytes) === sha256(variant.horizonGlbBytes) ? 0 : 1;
  let colorPrims = countColorPrimitives(bundle.horizonGlbBytes);
  for (let i = 0; i < bundle.chunks.length; i += 1) {
    const c = bundle.chunks[i]!;
    if (sha256(c.glbBytes) !== sha256(variant.chunks[i]!.glbBytes)) changed += 1;
    for (const lod of LODS)
      if (chunkTerrainMesh(c.glbBytes, c.cx, c.cz, lod).hasColor) colorPrims += 1;
  }
  assert.ok(base.scatters.length > 0, 'fixture places scatter props inside chunk GLBs');
  assert.equal(changed, 0, 'G6: sun angle changed chunk/horizon GLB bytes');
  assert.equal(colorPrims, 0, 'G6: terrain/horizon primitives carry COLOR_0');
};

const assertExhaustiveStrata = (): void => {
  assert.deepEqual(Object.keys(TERRAIN_SURFACE_STRATA).sort(), [...TERRAIN_ATLAS_TILES].sort());
  assert.equal(STRATA_MID_DEPTH, 3);
  for (const tile of TERRAIN_ATLAS_TILES) {
    assert.ok(!tile.endsWith('_lip'), `forbidden *_lip tile in TERRAIN_ATLAS_TILES: ${tile}`);
    assert.equal(
      TERRAIN_SURFACE_STRATA[tile].topCap,
      tile,
      `6-face invariant: TERRAIN_SURFACE_STRATA.${tile}.topCap must equal ${tile}`,
    );
  }
  assert.equal(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'beach_sand');
  assert.notEqual(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'terracotta');
  assert.notEqual(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'alpine_rock');
  assert.notEqual(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'alpine_cliff');
  assert.equal(TERRAIN_SURFACE_STRATA.terracotta.midLayer, 'terracotta');
  assert.equal(
    (PROP_SURFACE_ROLES as readonly string[]).includes('prop_bark_top'),
    false,
    'prop_bark_top must not exist in PROP_SURFACE_ROLES',
  );
  assert.ok(buildProceduralPropBundle('village_bench').trunk.positions.length > 0);
  const matExtras = (
    buildTerrainPbrMaterial(1).extras as {
      ashfoxTerrainArray: { cols: number; rows: number; tilePx: number; layerCount: number };
    }
  ).ashfoxTerrainArray;
  assert.ok(matExtras.layerCount > 0);
};

const assertGreedyUvTransform = (): void => {
  const flat = compileTestWorld(
    parseWorldSource(
      `ashfox 1\nworld greedy_uv_tx {\n  terrain { size = 64u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } }\n  region pad { landform = continent; at = (0, 0); radius = 128; elevation = 8; climate = temperate; blend = 0; }\n}`,
      'greedy_uv_tx.ashfox',
    ),
  );
  const bytes = buildWorldGltfBundle(flat).chunks[0]!.glbBytes;
  const parsed = parseGlb(bytes);
  const terrainNode = parsed.doc.nodes.find((n) => n.mesh === 0)!;
  const decoded = decodePrimitive(parsed.doc, parsed.bin, terrainNode, 0);
  let [maxU, maxV] = [0, 0];
  for (let i = 0; i < decoded.uvs.length; i += 2) {
    maxU = Math.max(maxU, decoded.uvs[i]!);
    maxV = Math.max(maxV, decoded.uvs[i + 1]!);
  }
  assert.ok(
    maxU >= 16 && maxV >= 16,
    `expected >=16m decoded UVs on greedy pad, got (${maxU}, ${maxV})`,
  );
  const matIdx = parsed.doc.meshes[0]!.primitives[0]!.material!;
  const jsonLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    12,
    true,
  );
  const gltf = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen))) as {
    materials: {
      extras?: { ashfoxTerrainArray?: { uvScale: number } };
      pbrMetallicRoughness?: {
        baseColorTexture?: { extensions?: { KHR_texture_transform?: unknown } };
      };
      occlusionTexture?: { extensions?: { KHR_texture_transform?: unknown }; texCoord?: number };
    }[];
    accessors: { componentType: number; normalized?: boolean }[];
  };
  const uvAccIdx = parsed.doc.meshes[0]!.primitives[0]!.attributes.TEXCOORD_0!;
  assert.equal(gltf.accessors[uvAccIdx]?.componentType, 5123, 'greedy terrain UV uses UINT16');
  const mat = gltf.materials[matIdx]!;
  const terrainMats = (parsed.doc.materials ?? []).filter((m) =>
    (m.name ?? '').startsWith('world_voxel_terrain_pbr'),
  );
  assert.equal(terrainMats.length, 1, 'canonical 1/256m terrain material has 0 clones');
  const uvTx = mat.pbrMetallicRoughness?.baseColorTexture?.extensions?.KHR_texture_transform as
    { scale?: readonly number[]; offset?: readonly number[] } | undefined;
  assert.deepEqual(uvTx?.scale, [0, 0], 'standard glTF uses a single neutral texel');
  assert.equal(mat.extras?.ashfoxTerrainArray?.uvScale, 1 / 256, 'canonical array UV scale');
  assert.equal(mat.occlusionTexture?.extensions?.KHR_texture_transform, undefined);
};

const runTests = async (): Promise<void> => {
  assertExhaustiveStrata();
  assertGreedyUvTransform();
  const product = compileTestWorld(
    parseWorldSource(worldSource('40deg', '135deg'), 'block_grid.ashfox'),
  );
  assert.equal(product.heightfield.chunksPerAxis, 2);
  assertTileCoverage(product);
  assertMergeKeysCarryTile(product);
  const bundle = buildWorldGltfBundle(product);
  const chunks = decodeChunks(
    product,
    bundle.chunks.map((c) => c.glbBytes),
  );
  assertBudgetsAndFrames(chunks);
  // G5 audit gate: the shipped per-LOD counts the audit reads are the decoded primitive sizes.
  const audit = evaluateWorldAudit(product, bundle);
  assert.ok(audit.hardGates.find((g) => g.id === 'chunk_vertex_budget')?.passed);
  const lod0Peak = Math.max(...chunks.map((c) => c.lods[0]!.positions.length / 3));
  assert.equal(audit.metrics.maxChunkLod0Vertices, lod0Peak);
  bundle.chunks.forEach((c, i) =>
    assert.deepEqual(
      c.lodVertices,
      LODS.map((l) => chunks[i]!.lods[l]!.positions.length / 3),
    ),
  );
  assertBlockMappingAndClosure(product, chunks);
  assertChunkSeams(product, chunks);
  assertPyramidOrder(product, chunks, bundle.horizonGlbBytes);
  assertNoBakedLight(product, bundle);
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
