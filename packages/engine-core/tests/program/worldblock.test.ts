import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { evaluateWorldAudit } from '../../src/audit/world';
import { compileWorld } from '../../src/compiler/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import {
  TERRAIN_ATLAS_TILES,
  atlasTileIndex,
} from '../../src/export/targets/gltf/world/worldAtlas';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { emitRiserSpanByTile } from '../../src/export/targets/gltf/world/worldRiserSpan';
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
  lodVertices: [143920, 27694, 6985],
  lodTriangles: [71960, 17958, 4518],
  g3NonManifoldEdges: 7,
  g4CoarseSameLodWallOverlapM2: [304, 1120],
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
  // grass, moss, snow, rock, sand, cobble, pebble, lichen, dirt, dirt_path.
  for (const t of [0, 2, 3, 5, 8, 9, 10, 11, 16, 17]) assert.ok(tiles.has(t), `tile ${t} absent`);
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
    nonUnitFaces: 0,
    uvOffSlot: 0,
    tileMismatchCells: 0,
    hashMismatch: 0,
    sideTileMismatch: 0,
    sideHashMismatch: 0,
  };
  const g3 = { tVertices: 0, nonManifoldEdges: 0, openEdgeM: 0 };
  const seen = new Set<string>();
  for (const c of chunks) {
    const lod0 = c.lods[0]!;
    // LOD0 is one block per face: every top tile spans exactly 1 m.
    const m = blockMapping(product, lod0, 1, seen);
    const cl = closure(lod0, c.bounds);
    for (const k of Object.keys(g1) as (keyof typeof g1)[]) g1[k] += m[k];
    for (const k of Object.keys(g3) as (keyof typeof g3)[]) g3[k] += cl[k];
  }
  // G1 lock: every LOD0 face is one 1 m block face showing one whole tile of the right slot.
  for (const k of Object.keys(g1) as (keyof typeof g1)[]) assert.equal(g1[k], 0, `G1 ${k}`);
  // The hash checks cover every variant, all 8 top orientations, and side lips, dirt, stone and
  // both U mirror states.
  const tops = [...seen].filter((k) => !k.startsWith('side:'));
  for (const v of [0, 1, 2])
    assert.ok(
      tops.some((k) => k.startsWith(`${v}:`)),
      `variant ${v}`,
    );
  for (let o = 0; o < 8; o += 1)
    assert.ok(
      tops.some((k) => k.endsWith(`:${o}`)),
      `orient ${o}`,
    );
  for (const tile of ['grass_lip', 'dirt', 'alpine_cliff'] as const)
    assert.ok(seen.has(`side:${atlasTileIndex(tile)}:0`), `side ${tile}`);
  assert.ok(seen.has(`side:${atlasTileIndex('dirt')}:1`), 'mirrored side');
  // G3 lock: no T-vertex and no open crack inside a chunk.
  assert.equal(g3.tVertices, 0, 'G3 T-vertices');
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
  // Every LOD's vertices sit on its own layer lattice, so no same-LOD seam has a T-vertex.
  for (const lod of LODS) assert.equal(seamTv[lod], 0, `G4 LOD${lod} seam T-vertices`);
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
const assertPyramidOrder = (chunks: readonly ChunkLods[], horizonGlb: Uint8Array): void => {
  const lod0 = new Map<string, number>();
  for (const c of chunks) for (const [k, h] of topCells(c.lods[0]!, Math.max)) lod0.set(k, h);
  for (const lod of [1, 2] as const) {
    let below = 0;
    for (const c of chunks)
      for (const [k, h] of topCells(c.lods[lod]!, Math.max))
        if (h < (lod0.get(k) ?? -Infinity) - 1e-4) below += 1;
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
        if (h > base + 1e-4) above += 1;
      }
    });
  }
  assert.ok(covered > 0, 'horizon covers the chunk area');
  assert.equal(above, 0, 'horizon cells above LOD0');
};

/** G6: lighting inputs (sky visibility, sun) must not reach exported geometry bytes. */
const assertNoBakedLight = (
  base: WorldProduct,
  bundle: ReturnType<typeof buildWorldGltfBundle>,
) => {
  const relit = compileWorld(parseWorldSource(worldSource('12deg', '300deg'), 'block_grid.ashfox'));
  const skylight = new Float32Array(relit.heightfield.skylight.length).fill(1);
  const variant = buildWorldGltfBundle({
    ...relit,
    heightfield: { ...relit.heightfield, skylight },
  });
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
  assert.equal(changed, 0, 'G6: sky visibility or sun changed chunk/horizon GLB bytes');
  assert.equal(colorPrims, 0, 'G6: terrain/horizon primitives carry COLOR_0');
};

const assertExhaustiveStrata = (): void => {
  assert.deepEqual(Object.keys(TERRAIN_SURFACE_STRATA).sort(), [...TERRAIN_ATLAS_TILES].sort());
  assert.equal(STRATA_MID_DEPTH, 3);
  assert.equal(TERRAIN_SURFACE_STRATA.beach_sand.topCap, 'beach_sand');
  assert.equal(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'terracotta');
  assert.notEqual(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'alpine_rock');
  assert.notEqual(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'alpine_cliff');
  assert.equal(TERRAIN_SURFACE_STRATA.terracotta.topCap, 'terracotta');
  assert.equal(TERRAIN_SURFACE_STRATA.terracotta.midLayer, 'terracotta');
  const buf = createTerrainMeshBuffers();
  emitRiserSpanByTile(
    buf,
    {
      axis: 'x',
      sign: 1,
      fixed: 1,
      tileM: 1,
      layerM: 1,
      stretchLip: false,
      seed: 1,
    },
    0,
    1,
    0,
    6,
    6,
    atlasTileIndex('beach_sand'),
  );
  assert.equal(buf.uv1?.length, (buf.positions.length / 3) * 2);
  assert.equal(buf.positions.length / 12, 6);
};

const runTests = async (): Promise<void> => {
  assertExhaustiveStrata();
  const product = compileWorld(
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
  assertPyramidOrder(chunks, bundle.horizonGlbBytes);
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
