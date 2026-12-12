import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  WORLD_FACE_EDGE,
  WORLD_FACE_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../library/sdk/spec/worldManifest';
import {
  atlasTileIndex,
  resolveAnyTileLayer,
} from '../../src/export/targets/gltf/world/worldAtlas';
import {
  createTerrainMeshBuffers,
  pushTerrainQuad,
} from '../../src/export/targets/gltf/world/worldBuffer';
import {
  setVoxelLocal,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import {
  FACE_SPECS,
  classifyFaceEdges,
  packFaceEdgeWord,
  remapFaceEdgeToUv,
  unpackFaceEdgeKinds,
} from '../../src/export/targets/gltf/world/worldFaceEdge';
import { emitBitboardGreedyMesh } from '../../src/export/targets/gltf/world/worldGreedyMesh';
import { bakeSkyExposureField } from '../../src/export/targets/gltf/world/worldSkyExposure';
import { buildWorldTerrainTextures } from '../../src/export/targets/gltf/world/worldChunk';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import { makeTestChunkVolume } from '../support/chunkvolume';
import { compileTestWorld } from '../support/world';
import { parseGlb, readAccessorBytes } from './blockglb';

const gltfValidator = createRequire(__filename)('gltf-validator') as {
  validateBytes(
    data: Uint8Array,
    options: { externalResourceFunction: (uri: string) => Promise<Uint8Array> },
  ): Promise<{ readonly issues: { readonly numErrors: number; readonly numWarnings: number } }>;
};

const STONE = resolveAnyTileLayer('arch_stone_brick');
const TIMBER = resolveAnyTileLayer('arch_timber_frame');
const GRASS = atlasTileIndex('grass_top');
const DIRT = atlasTileIndex('dirt');

const makeVol = (n = 8, height = 10): ChunkVoxelVolume =>
  makeTestChunkVolume({ originX: 0, originZ: 0, n, minY: 0, height, skyLightFill: 255 });

const setWaterTop = (vol: ChunkVoxelVolume, cx: number, cz: number, ly: number): void => {
  const px = cx + 1;
  const pz = cz + 1;
  vol.waterTopLy[pz * vol.stride + px] = ly;
  vol.wetCol[pz * vol.stride + px] = 1;
};

/** Direction vectors for each of the four face edges `(-U, +U, -V, +V)`. */
const edgeDirs = (faceIdx: number): readonly (readonly [number, number, number])[] => {
  const { uAxis: u, vAxis: v } = FACE_SPECS[faceIdx]!;
  return [
    [-u[0], -u[1], -u[2]],
    [u[0], u[1], u[2]],
    [-v[0], -v[1], -v[2]],
    [v[0], v[1], v[2]],
  ];
};

/**
 * Verifies all 7 edge kinds (0..6) on all 4 edges (-U, +U, -V, +V) using isolated hand-built voxel
 * fixtures on both horizontal (+Y) and vertical (+Z) faces.
 */
const testAllSevenEdgeKindsOnAllFourEdges = (): void => {
  const cx = 3;
  const ly = 4;
  const cz = 3;

  for (const faceIdx of [0, 2] as const) {
    const [nx, ny, nz] = FACE_SPECS[faceIdx]!.normal;
    const dirs = edgeDirs(faceIdx);

    for (let edge = 0; edge < 4; edge += 1) {
      const [dx, dy, dz] = dirs[edge]!;
      const label = `face=${faceIdx} edge=${edge}`;

      // Kind 0: continue (same layer, coplanar neighbour).
      {
        const vol = makeVol();
        setVoxelLocal(vol, cx, ly, cz, STONE);
        setVoxelLocal(vol, cx + dx, ly + dy, cz + dz, STONE);
        const kinds = unpackFaceEdgeKinds(classifyFaceEdges(vol, cx, ly, cz, faceIdx, STONE));
        assert.equal(kinds[edge], WORLD_FACE_EDGE.kindContinue, `kind 0 continue (${label})`);
      }

      // Kind 1: convex corner (air beyond, backed by solid behind the face).
      {
        const vol = makeVol();
        setVoxelLocal(vol, cx, ly, cz, STONE);
        setVoxelLocal(vol, cx - nx, ly - ny, cz - nz, STONE);
        const kinds = unpackFaceEdgeKinds(classifyFaceEdges(vol, cx, ly, cz, faceIdx, STONE));
        assert.equal(kinds[edge], WORLD_FACE_EDGE.kindConvex, `kind 1 convex (${label})`);
      }

      // Kind 2: concave corner (solid block protruding in front across the edge).
      {
        const vol = makeVol();
        setVoxelLocal(vol, cx, ly, cz, STONE);
        setVoxelLocal(vol, cx + nx + dx, ly + ny + dy, cz + nz + dz, STONE);
        const kinds = unpackFaceEdgeKinds(classifyFaceEdges(vol, cx, ly, cz, faceIdx, STONE));
        assert.equal(kinds[edge], WORLD_FACE_EDGE.kindConcave, `kind 2 concave (${label})`);
      }

      // Kind 3: material change (coplanar neighbour with different built layer).
      {
        const vol = makeVol();
        setVoxelLocal(vol, cx, ly, cz, STONE);
        setVoxelLocal(vol, cx + dx, ly + dy, cz + dz, TIMBER);
        const kinds = unpackFaceEdgeKinds(classifyFaceEdges(vol, cx, ly, cz, faceIdx, STONE));
        assert.equal(kinds[edge], WORLD_FACE_EDGE.kindMaterialChange, `kind 3 material (${label})`);
      }

      // Kind 4: ground contact (built face meeting natural terrain across the edge).
      {
        const vol = makeVol();
        setVoxelLocal(vol, cx, ly, cz, STONE);
        setVoxelLocal(vol, cx + dx, ly + dy, cz + dz, GRASS);
        const kinds = unpackFaceEdgeKinds(classifyFaceEdges(vol, cx, ly, cz, faceIdx, STONE));
        assert.equal(kinds[edge], WORLD_FACE_EDGE.kindGroundContact, `kind 4 ground (${label})`);
      }

      // Kind 5: water contact (dry face meeting water in front-beside or beside cell).
      {
        const vol = makeVol();
        setVoxelLocal(vol, cx, ly, cz, STONE);
        setVoxelLocal(vol, cx - nx, ly - ny, cz - nz, STONE);
        setWaterTop(vol, cx + dx, cz + dz, ly + dy);
        const kinds = unpackFaceEdgeKinds(classifyFaceEdges(vol, cx, ly, cz, faceIdx, STONE));
        assert.equal(kinds[edge], WORLD_FACE_EDGE.kindWaterContact, `kind 5 water (${label})`);
      }

      // Kind 6: open (air beyond and no solid behind — 1-block-thick wall / floating slab).
      {
        const vol = makeVol();
        setVoxelLocal(vol, cx, ly, cz, STONE);
        const kinds = unpackFaceEdgeKinds(classifyFaceEdges(vol, cx, ly, cz, faceIdx, STONE));
        assert.equal(kinds[edge], WORLD_FACE_EDGE.kindOpen, `kind 6 open (${label})`);
      }
    }
  }

  // Vertical wall standing directly on natural terrain: bottom edge (-V) is ground contact even
  // when there is a drop-off in front of the wall (front is air, beside below is dirt).
  {
    const vol = makeVol();
    setVoxelLocal(vol, 3, 4, 3, STONE);
    setVoxelLocal(vol, 3, 3, 3, DIRT);
    const kinds = unpackFaceEdgeKinds(classifyFaceEdges(vol, 3, 4, 3, 2, STONE));
    assert.equal(kinds[2], WORLD_FACE_EDGE.kindGroundContact, 'vertical bottom on dirt');
  }

  // Submerged vertical pier wall crossing the waterline on +V is water contact on +V.
  {
    const vol = makeVol();
    setVoxelLocal(vol, 3, 4, 3, STONE);
    setVoxelLocal(vol, 3, 5, 3, STONE);
    setWaterTop(vol, 3, 4, 4);
    const submergedKinds = unpackFaceEdgeKinds(classifyFaceEdges(vol, 3, 4, 3, 2, STONE));
    assert.equal(submergedKinds[3], WORLD_FACE_EDGE.kindWaterContact, 'submerged +V waterline');
    const dryAboveKinds = unpackFaceEdgeKinds(classifyFaceEdges(vol, 3, 5, 3, 2, STONE));
    assert.equal(dryAboveKinds[2], WORLD_FACE_EDGE.kindWaterContact, 'dry -V waterline');
  }
};

const minimalWorld = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world face_edge_test {
  terrain { size = 128u; chunk_size = 32u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 64; elevation = 4; climate = temperate; blend = 0; }
}`,
    'faceedge.ashfox',
  ),
);

interface DecodedQuad {
  readonly normal: readonly [number, number, number];
  readonly edgeWord: number;
  readonly st: readonly [number, number];
  readonly uSpan: number;
  readonly vSpan: number;
}

const decodeEmittedQuads = (buf: ReturnType<typeof createTerrainMeshBuffers>): DecodedQuad[] => {
  const quads: DecodedQuad[] = [];
  const vertCount = buf.positions.length / 3;
  assert.equal(vertCount % 4, 0);
  assert.equal(buf.faceEdge!.length, vertCount * 2);
  assert.equal(buf.faceSt!.length, vertCount * 2);
  for (let q = 0; q < vertCount; q += 4) {
    const e0 = buf.faceEdge![q * 2]!;
    const e1 = buf.faceEdge![q * 2 + 1]!;
    const s0 = buf.faceSt![q * 2]!;
    const s1 = buf.faceSt![q * 2 + 1]!;
    assert.equal(e1 & 0xf0, 0, 'top 4 reserved bits of _FACE_EDGE are zero');
    for (let k = 1; k < 4; k += 1) {
      assert.equal(buf.faceEdge![(q + k) * 2], e0);
      assert.equal(buf.faceEdge![(q + k) * 2 + 1], e1);
      assert.equal(buf.faceSt![(q + k) * 2], s0);
      assert.equal(buf.faceSt![(q + k) * 2 + 1], s1);
    }
    const us = [0, 1, 2, 3].map((k) => buf.uvs[(q + k) * 2]!);
    const vs = [0, 1, 2, 3].map((k) => buf.uvs[(q + k) * 2 + 1]!);
    quads.push({
      normal: [buf.normals[q * 3]!, buf.normals[q * 3 + 1]!, buf.normals[q * 3 + 2]!],
      edgeWord: e0 | (e1 << 8),
      st: [s0, s1],
      uSpan: Math.round(Math.max(...us) - Math.min(...us)),
      vSpan: Math.round(Math.max(...vs) - Math.min(...vs)),
    });
  }
  return quads;
};

/**
 * Verifies greedy merging:
 * 1. Uniform 3x2 top slab with uniform outer edges merges into a single 3x2 quad (`_FACE_ST=[3,2]`).
 * 2. Mixed-neighbour outer edge along a 4x1 top strip splits into separate quads wherever the outer
 *    edge kind changes (convex vs. concave / material change).
 * 3. Mixed-neighbour top edge on a 2x2 patch splits so no merged quad has a non-uniform outer edge.
 */
const testGreedyMergeSplitsOnMixedOuterEdges = (): void => {
  // 1. Uniform 3x2 slab backed by solid below -> merges into 1 top quad of size 3x2 with convex edges.
  {
    const vol = makeVol();
    for (let x = 2; x <= 4; x += 1) {
      for (let z = 2; z <= 3; z += 1) {
        setVoxelLocal(vol, x, 2, z, STONE);
        setVoxelLocal(vol, x, 3, z, STONE);
      }
    }
    const buf = createTerrainMeshBuffers();
    emitBitboardGreedyMesh(
      vol,
      minimalWorld,
      buf,
      4,
      true,
      bakeSkyExposureField(vol, minimalWorld),
    );
    const topQuads = decodeEmittedQuads(buf).filter((q) => q.normal[1] === 1);
    assert.equal(topQuads.length, 1, 'uniform 3x2 slab merges into 1 top quad');
    const q = topQuads[0]!;
    assert.deepEqual(q.st, [q.uSpan, q.vSpan]);
    assert.deepEqual([...q.st].sort(), [2, 3]);
    assert.deepEqual(unpackFaceEdgeKinds(q.edgeWord), [1, 1, 1, 1]);
  }

  // 2. 4x1 stone strip (x=1..4, z=3, y=3) with mixed +V (z=2) neighbours:
  //    x=1,2 border grass (ground contact = 4); x=3,4 border air (convex = 1).
  //    The strip MUST split into two 2x1 top quads instead of merging into 4x1.
  {
    const vol = makeVol();
    for (let x = 1; x <= 4; x += 1) {
      setVoxelLocal(vol, x, 2, 3, STONE);
      setVoxelLocal(vol, x, 3, 3, STONE);
    }
    setVoxelLocal(vol, 1, 3, 2, GRASS);
    setVoxelLocal(vol, 2, 3, 2, GRASS);
    const buf = createTerrainMeshBuffers();
    emitBitboardGreedyMesh(
      vol,
      minimalWorld,
      buf,
      4,
      true,
      bakeSkyExposureField(vol, minimalWorld),
    );
    const stoneTopQuads = decodeEmittedQuads(buf).filter(
      (q) => q.normal[1] === 1 && q.uSpan * q.vSpan > 0,
    );
    // Grass contributes one 2x1 top quad; the 4x1 stone strip must split into TWO 2x1 quads.
    const twoByOne = stoneTopQuads.filter((q) => Math.max(q.st[0], q.st[1]) === 2);
    assert.equal(twoByOne.length, 3, '2x1 grass + two split 2x1 stone quads (never a 4x1 quad)');
    assert.equal(
      stoneTopQuads.some((q) => q.st[0] === 4 || q.st[1] === 4),
      false,
      'mixed outer edge must prevent 4x1 merge',
    );
    // Verify one stone quad carries ground contact (4) and the other carries convex (1) on its +V edge.
    const edgeSets = stoneTopQuads.map((q) => unpackFaceEdgeKinds(q.edgeWord));
    assert.ok(
      edgeSets.some((e) => e.includes(WORLD_FACE_EDGE.kindGroundContact)),
      'left stone half carries ground contact edge',
    );
    assert.ok(
      edgeSets.some(
        (e) =>
          e.includes(WORLD_FACE_EDGE.kindContinue) &&
          e.includes(WORLD_FACE_EDGE.kindConvex) &&
          !e.includes(WORLD_FACE_EDGE.kindGroundContact),
      ),
      'right stone half carries convex + internal continue seam',
    );
  }

  // 3. 2x2 stone patch (x=2..3, z=2..3, y=3) with mixed top (+V, z=1) edge:
  //    (2,3,1) is timber (material change = 3), while (3,3,1) is air (convex = 1).
  //    Must split row 1 instead of emitting one 2x2 quad.
  {
    const vol = makeVol();
    for (let x = 2; x <= 3; x += 1) {
      for (let z = 2; z <= 3; z += 1) {
        setVoxelLocal(vol, x, 2, z, STONE);
        setVoxelLocal(vol, x, 3, z, STONE);
      }
    }
    setVoxelLocal(vol, 2, 3, 1, TIMBER);
    const buf = createTerrainMeshBuffers();
    emitBitboardGreedyMesh(
      vol,
      minimalWorld,
      buf,
      4,
      true,
      bakeSkyExposureField(vol, minimalWorld),
    );
    const topQuads = decodeEmittedQuads(buf).filter((q) => q.normal[1] === 1);
    assert.equal(
      topQuads.some((q) => q.st[0] === 2 && q.st[1] === 2),
      false,
      '2x2 patch with mixed top outer edge must split',
    );
  }
};

/** Verifies UV remapping (`rot90`, `flipV`) and non-greedy default (`[0, 0]` / `[1, 1]`). */
const testUvRemapAndNonGreedyDefault = (): void => {
  const word = packFaceEdgeWord(1, 2, 3, 4);
  const id = remapFaceEdgeToUv(word, 5, 3, false, false);
  assert.deepEqual(unpackFaceEdgeKinds(id.edge[0] | (id.edge[1] << 8)), [1, 2, 3, 4]);
  assert.deepEqual(id.st, [5, 3]);

  const rot = remapFaceEdgeToUv(word, 5, 3, true, false);
  assert.deepEqual(unpackFaceEdgeKinds(rot.edge[0] | (rot.edge[1] << 8)), [3, 4, 1, 2]);
  assert.deepEqual(rot.st, [3, 5]);

  const flip = remapFaceEdgeToUv(word, 5, 3, false, true);
  assert.deepEqual(unpackFaceEdgeKinds(flip.edge[0] | (flip.edge[1] << 8)), [1, 2, 4, 3]);
  assert.deepEqual(flip.st, [5, 3]);

  const buf = createTerrainMeshBuffers();
  pushTerrainQuad(buf, [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1], [0, 1, 0], [0, 0, 1, 0, 1, 1, 0, 1]);
  assert.deepEqual(buf.faceEdge, [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(buf.faceSt, [1, 1, 1, 1, 1, 1, 1, 1]);
};

/**
 * Verifies exported chunk GLB layout, accessor types, bufferView sharing, value ranges,
 * determinism, and 0 errors / 0 warnings from `gltf-validator`.
 */
const testChunkGlbContractAndValidation = async (): Promise<void> => {
  const first = buildWorldChunkArtifact(minimalWorld, 1, 1);
  const second = buildWorldChunkArtifact(minimalWorld, 1, 1);
  assert.equal(Buffer.compare(first.glbBytes, second.glbBytes), 0, 'chunk GLB is deterministic');

  const { doc, bin } = parseGlb(first.glbBytes);
  const terrainMeshes = doc.meshes.filter((m) => m.extras?.ashfoxRole === 'terrain');
  assert.equal(terrainMeshes.length, 3, 'terrain emits LOD0/LOD1/LOD2');

  for (const [lod, mesh] of terrainMeshes.entries()) {
    const prim = mesh.primitives[0]!;
    const posCount = doc.accessors[prim.attributes.POSITION!]!.count;
    const skyEdgeIdx = prim.attributes[WORLD_SKY_EDGE_ATTRIBUTE];
    const stIdx = prim.attributes[WORLD_FACE_ST_ATTRIBUTE];
    assert.ok(skyEdgeIdx !== undefined, `${lod} carries ${WORLD_SKY_EDGE_ATTRIBUTE}`);
    assert.ok(stIdx !== undefined, `${lod} carries ${WORLD_FACE_ST_ATTRIBUTE}`);
    assert.equal(
      (prim.attributes as Record<string, number | undefined>)._SKY_ACCESS,
      undefined,
      'legacy _SKY_ACCESS removed',
    );
    assert.equal(
      (prim.attributes as Record<string, number | undefined>)._SKY_EXPOSURE,
      undefined,
      'legacy _SKY_EXPOSURE removed',
    );

    const skyEdgeAcc = doc.accessors[skyEdgeIdx]!;
    const stAcc = doc.accessors[stIdx]!;
    assert.deepEqual(
      [
        skyEdgeAcc.type,
        skyEdgeAcc.componentType,
        skyEdgeAcc.normalized,
        skyEdgeAcc.byteOffset ?? 0,
      ],
      ['VEC4', 5121, true, WORLD_FACE_EDGE.skyEdgeByteOffset],
    );
    assert.deepEqual(
      [stAcc.type, stAcc.componentType, stAcc.normalized, stAcc.byteOffset ?? 0],
      ['VEC2', 5121, undefined, WORLD_FACE_EDGE.stByteOffset],
    );
    assert.equal(skyEdgeAcc.count, posCount);
    assert.equal(stAcc.count, posCount);
    assert.equal(skyEdgeAcc.bufferView, stAcc.bufferView, 'skyEdge and st share one bufferView');
    const view = doc.bufferViews[skyEdgeAcc.bufferView]!;
    assert.equal(view.byteStride, WORLD_FACE_EDGE.viewByteStride);

    const skyEdgeBytes = readAccessorBytes(doc, bin, skyEdgeIdx);
    const stBytes = readAccessorBytes(doc, bin, stIdx);
    assert.equal(skyEdgeBytes.byteLength, posCount * 4);
    assert.equal(stBytes.byteLength, posCount * 2);
    const faceKeys = new Set<number>();
    let previousKey = -1;
    let runs = 0;
    for (let i = 0; i < posCount; i += 1) {
      const lo = skyEdgeBytes[i * 4 + 2]!;
      const hi = skyEdgeBytes[i * 4 + 3]!;
      assert.equal(hi & 0xf0, 0, 'top 4 bits of _SKY_EDGE.zw are zero');
      const kinds = unpackFaceEdgeKinds(lo | (hi << 8));
      for (const k of kinds) assert.ok(k <= WORLD_FACE_EDGE.kindOpen, `valid edge kind ${k}`);
      const su = stBytes[i * 2]!;
      const sv = stBytes[i * 2 + 1]!;
      assert.ok(su >= 1 && su <= 255 && sv >= 1 && sv <= 255, `valid _FACE_ST (${su}, ${sv})`);
      const key = lo | (hi << 8) | (su << 16) | (sv << 24);
      faceKeys.add(key);
      if (key !== previousKey) runs += 1;
      previousKey = key;
    }
    // Meshopt deltas stay small when faces with equal edges and extents stay together.
    assert.ok(faceKeys.size > 1, `LOD ${lod} exercises multiple face groups`);
    assert.equal(runs, faceKeys.size, `LOD ${lod} has one vertex run per face group`);
  }

  const textures = new Map(
    buildWorldTerrainTextures().map((t) => [t.path.replace(/^chunks\//, ''), t.bytes]),
  );
  const report = await gltfValidator.validateBytes(first.glbBytes, {
    externalResourceFunction: async (uri: string) => {
      const bytes = textures.get(uri);
      if (!bytes) throw new Error(`Missing external resource ${uri}`);
      return bytes;
    },
  });
  assert.deepEqual([report.issues.numErrors, report.issues.numWarnings], [0, 0]);
};

testAllSevenEdgeKindsOnAllFourEdges();
testGreedyMergeSplitsOnMixedOuterEdges();
testUvRemapAndNonGreedyDefault();
const pending = testChunkGlbContractAndValidation();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
