import { testLayer } from '../support/atlas';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { WorldProduct, WorldScatterInstance } from '../../src/compiler/world/contract';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { leafBlocks as TREE_LEAF_BLOCKS } from '../support/blocks';

import {
  addSubVoxelWorld,
  clearVoxelLocal,
  getLayerWorld,
  setVoxelWorld,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import {
  getLeafLocal,
  type ChunkLeafVolume,
} from '../../src/export/targets/gltf/world/worldLeafVolume';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { placeTreeOffset } from '../../src/compiler/world/worldTreePlan';
import { planTreeStamp, type TreeStampPlan } from '../../src/compiler/world/treeStamp';
import { stampWorldTrees } from '../../src/export/targets/gltf/world/worldTreeStamp';
import { parseWorldSource } from '../../src/project/world';
import { ALL_TREE_IMPORTS, compileTestWorld } from '../support/world';

const FLAT_SRC = `ashfox 1
world tree_seam_probe {
${ALL_TREE_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; seed = 7; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 128; elevation = 16; climate = temperate; blend = 0; }
}`;
const base = compileTestWorld(parseWorldSource(FLAT_SRC, 'tree_seam_probe.ashfox'));
const groundAt = (wx: number, wz: number): number =>
  Math.round(
    sampleVoxelColumnElevation(
      base.heightfield.heights,
      base.heightfield.gridSize,
      base.heightfield.size,
      base.heightfield.chunkSize,
      wx,
      wz,
    ),
  );

const treeAt = (asset: string, bx: number, bz: number): WorldScatterInstance => ({
  scatterName: 'probe',
  asset,
  position: [bx + 0.5, groundAt(bx + 0.5, bz + 0.5), bz + 0.5],
  rotationY: 0,
  scale: 1,
  biome: 'temperate_grass',
});

interface Stamped {
  readonly vol: ChunkVoxelVolume;
  readonly lv: ChunkLeafVolume;
}

const stampChunk = (
  prod: WorldProduct,
  ox: number,
  oz: number,
  edit?: (vol: ChunkVoxelVolume) => void,
): Stamped => {
  const scratch = ensureChunkColumnScratch(null, 66 * 66);
  fillChunkColumnScratch(prod, ox, oz, 1, 64, scratch);
  const vol = buildChunkVoxelVolume(prod, scratch, ox, oz, 64, 1);
  edit?.(vol);
  return { vol, lv: stampWorldTrees(vol, prod, scratch) };
};

const leafAt = (s: Stamped, wx: number, wy: number, wz: number): number =>
  getLeafLocal(s.lv, wx - s.lv.originX, wy - s.lv.minY, wz - s.lv.originZ);

const LEAF_NAMES: ReadonlySet<string> = new Set(TREE_LEAF_BLOCKS.map((b) => b.name));

/** World cells a plan stamps, split into bark and leaf, keyed `x,y,z`. */
const plannedCells = (plan: TreeStampPlan, e: WorldScatterInstance) => {
  const [bx, gy, bz] = [Math.floor(e.position[0]), e.position[1], Math.floor(e.position[2])];
  const bark = new Map<string, readonly [number, number, number]>();
  const leaf = new Map<string, readonly [number, number, number]>();
  const { cells, palette } = plan.variant;
  for (let i = 0; i < cells.length; i += 4) {
    const [dx, dz] = placeTreeOffset(plan, cells[i]!, cells[i + 2]!);
    const p = [bx + dx, gy + plan.yEmbed + cells[i + 1]!, bz + dz] as const;
    (LEAF_NAMES.has(palette[cells[i + 3]!]!) ? leaf : bark).set(p.join(','), p);
  }
  return { bark, leaf };
};

const inCore = (s: Stamped, wx: number, wz: number): boolean =>
  wx >= s.vol.originX && wx < s.vol.originX + 64 && wz >= s.vol.originZ && wz < s.vol.originZ + 64;

const ORIGINS = [
  [-64, -64],
  [0, -64],
  [-64, 0],
  [0, 0],
] as const;

const CATALOG_BARK_LAYERS = new Set(TREE_BARK_BLOCKS.map((b) => testLayer(b.side)));

/** Stamps one tree into all four chunks and verifies trunk-chunk ownership, zero duplicate quads, and zero live bark voxels. */
const assertSeamlessHierarchy = (asset: string, bx: number, bz: number): void => {
  const plan = planTreeStamp(base, asset, bx, bz)!;
  assert.ok(plan.variant.hierarchy, `${asset} uses TreeHierarchy`);
  const tree = treeAt(asset, bx, bz);
  const prod: WorldProduct = { ...base, scatters: [tree] };
  const chunks = ORIGINS.map(([ox, oz]) => ({
    ox,
    oz,
    stamped: stampChunk(prod, ox, oz),
    lod0: buildVoxelRegionMesh(prod, ox, oz, 64, 1),
    lod2: buildVoxelRegionMesh(prod, ox, oz, 64, 4, {
      downsample: { mode: 'ceilMax', layerM: 4, baseStepM: 1 },
    }),
  }));
  let woodOwners = 0;
  let leafOwners = 0;
  let shadeCount = 0;
  for (const c of chunks) {
    // Zero live-tree bark voxels stamped into ChunkVoxelVolume.
    for (let i = 0; i < c.stamped.vol.layers.length; i += 1) {
      const layer = c.stamped.vol.layers[i]! - 1;
      assert.equal(
        CATALOG_BARK_LAYERS.has(layer),
        false,
        `${asset} must not stamp live bark voxel into ChunkVoxelVolume`,
      );
    }
    shadeCount += c.stamped.lv.count;
    if (c.lod0.treeWood && c.lod0.treeWood.indices.length > 0) {
      woodOwners += 1;
      assert.ok(
        c.lod2.treeWood && c.lod2.treeWood.indices.length > 0,
        `${asset} owning chunk emits LOD2 wood reaching its crown`,
      );
      assert.ok(
        c.lod0.treeWood.indices.length > c.lod2.treeWood.indices.length,
        `${asset} LOD2 wood simplifies cleanly`,
      );
    }
    if (c.lod0.leaves && c.lod0.leaves.indices.length > 0) {
      leafOwners += 1;
      assert.ok(
        c.lod2.leaves && c.lod2.leaves.indices.length > 0,
        `${asset} owning chunk emits LOD2 crown`,
      );
    }
  }
  assert.equal(woodOwners, 1, `${asset} wood owned by exactly one chunk (zero seam duplicates)`);
  assert.equal(leafOwners, 1, `${asset} crown owned by exactly one chunk (zero seam duplicates)`);
  assert.ok(shadeCount > 0, `${asset} projects canopy shade into ChunkLeafVolume`);
};

// 1. Boundary-straddling oaks and wide-crown willows across the 4-chunk corner keep single-chunk
//    wood+leaf ownership (zero duplicates) and continuous seeded yaw/scale variation.
const yaws = new Set<number>();
for (let bx = -2; bx <= 1; bx += 1) {
  for (let bz = -2; bz <= 1; bz += 1) {
    const plan = planTreeStamp(base, 'english_oak', bx, bz)!;
    yaws.add(Math.round(plan.yawRad * 100));
    if (bx >= -1 && bx <= 0 && bz >= -1 && bz <= 0) {
      assertSeamlessHierarchy('english_oak', bx, bz);
    }
  }
}
assert.ok(yaws.size >= 12, `continuous yaw varies across adjacent placements (${yaws.size})`);
assertSeamlessHierarchy('weeping_willow', 0, -1);

// 2. A post-compile terrain hole is never overwritten with invented bark support voxels.
const SLOPE_X = 20;
const SLOPE_Z = -20;
const slopeTree = treeAt('english_oak', SLOPE_X, SLOPE_Z);
const slopeProd: WorldProduct = { ...base, scatters: [slopeTree] };
const gy = slopeTree.position[1];
const slope = stampChunk(slopeProd, 0, -64, (vol) => {
  for (let wz = SLOPE_Z - 4; wz <= SLOPE_Z + 4; wz += 1) {
    for (let wx = SLOPE_X; wx <= SLOPE_X + 4; wx += 1) {
      const cx = Math.floor((wx - vol.originX) / vol.stepM);
      const cz = Math.floor((wz - vol.originZ) / vol.stepM);
      for (let d = 1; d <= 3; d += 1) {
        const ly = Math.floor((gy - d - vol.minY) / vol.stepY);
        clearVoxelLocal(vol, cx, ly, cz);
      }
    }
  }
});
assert.ok(
  getLayerWorld(slope.vol, SLOPE_X + 1, gy - 1, SLOPE_Z) < 0,
  'export preserves cleared terrain cell without inventing voxel bark',
);

// 3. No clip: soft canopy shade never overwrites architecture blocks or sub-voxel cells.
const clipTree = treeAt('english_oak', -20, 20);
const clipProd: WorldProduct = { ...base, scatters: [clipTree] };
const WALL = testLayer('arch_stone_brick');
const clipY = clipTree.position[1];
const clip = stampChunk(clipProd, -64, 0, (vol) => {
  for (let dy = 0; dy <= 10; dy += 1) setVoxelWorld(vol, -20, clipY + dy, 20, WALL);
  addSubVoxelWorld(vol, -19, clipY + 6, 20, 'lantern', WALL, 0);
});
for (let dy = 0; dy <= 10; dy += 1) {
  assert.equal(getLayerWorld(clip.vol, -20, clipY + dy, 20), WALL, 'architecture survives');
  assert.equal(leafAt(clip, -20, clipY + dy, 20), 0, 'no canopy shade inside architecture');
}
assert.equal(leafAt(clip, -19, clipY + 6, 20), 0, 'no canopy shade in sub-voxel');
assert.ok(clip.lv.count > 0, 'rest of canopy shade still projects');

// 4. Tree GlbPerformanceKind budget: catalog canopies keep LOD1 <= 0.60 of LOD0 leaves, and LOD2
//    always keeps visible wood reaching the crown.
const TREE_MAX_LOD1_RATIO = 0.6;
const FOREST_SRC = `ashfox 1
world tree_lod_probe {
${ALL_TREE_IMPORTS}
  terrain { size = 64u; chunk_size = 64u; seed = 13; hydrology { rivers = 0; lakes = false; } }
  region wood { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
  scatter wild { asset = wild_tree; biome = any; density = 0.3; min_spacing = 8; avoid = [settlements]; }
}`;
const forest = compileTestWorld(parseWorldSource(FOREST_SRC, 'tree_lod_probe.ashfox'));
const lod0 = buildVoxelRegionMesh(forest, -32, -32, 64, 1);
const lod1 = buildVoxelRegionMesh(forest, -32, -32, 64, 2, {
  downsample: { mode: 'ceilMax', layerM: 2, baseStepM: 1 },
});
const lod2 = buildVoxelRegionMesh(forest, -32, -32, 64, 4, {
  downsample: { mode: 'ceilMax', layerM: 4, baseStepM: 1 },
});
const t0 = (lod0.leaves?.indices.length ?? 0) / 3;
const t1 = (lod1.leaves?.indices.length ?? 0) / 3;
assert.ok(t0 > 0, 'forest chunk emits catalog leaves');
assert.ok(t1 / t0 <= TREE_MAX_LOD1_RATIO, `LOD1/LOD0 leaf ratio ${(t1 / t0).toFixed(3)} <= 0.60`);
assert.ok(
  (lod0.treeWood?.indices.length ?? 0) > (lod1.treeWood?.indices.length ?? 0) &&
    (lod1.treeWood?.indices.length ?? 0) > (lod2.treeWood?.indices.length ?? 0) &&
    (lod2.treeWood?.indices.length ?? 0) > 0,
  'tapered world tree wood simplifies monotonically across LOD0 -> LOD1 -> LOD2 without vanishing',
);

// 5. Cold/warm double compile: identical voxel, shade, wood and leaf geometry for the same chunk.
const digest = (s: Stamped): string =>
  crypto.createHash('sha256').update(s.vol.layers).update(s.lv.cells).digest('hex');
const warm = compileTestWorld(parseWorldSource(FOREST_SRC, 'tree_lod_probe.ashfox'));
assert.equal(digest(stampChunk(forest, -32, -32)), digest(stampChunk(warm, -32, -32)));
const warmLod0 = buildVoxelRegionMesh(warm, -32, -32, 64, 1);
assert.deepEqual(
  lod0.treeWood?.positions,
  warmLod0.treeWood?.positions,
  'tree wood is deterministic',
);

console.log(
  `worldtreeseam: hierarchy ownership, zero live bark voxels, no-clip, LOD1 ${(t1 / t0).toFixed(3)} verified`,
);

import { worldLod0ColumnGrid } from '../../src/compiler/world/columnGrid';
import { PlacementResolver } from '../../src/compiler/world/placement';
import { stampGeometry } from '../../src/compiler/world/stampShape';
import { getChunkBlockProps } from '../../src/export/targets/gltf/world/worldTreeIndex';
import { barkBlocks as TREE_BARK_BLOCKS } from '../support/blocks';

// The embedded variant has a wider second row. Its mask must follow the actual
// contact, while the authored negative root stays below the ground plane.
{
  const size = 1560,
    chunkSize = 130,
    gridSize = 513,
    cells = gridSize ** 2;
  // Halo columns sample the enlarged grid outside the prepared chunk scratch.
  const normals = new Float32Array(cells * 3);
  for (let i = 1; i < normals.length; i += 3) normals[i] = 1;
  const heightfield = {
    ...base.heightfield,
    size,
    chunkSize,
    gridSize,
    chunksPerAxis: 12,
    cellSize: size / (gridSize - 1),
    heights: new Float32Array(cells).fill(5),
    waterLevel: new Float32Array(cells).fill(-20),
    normals,
    biomes: new Uint8Array(cells).fill(base.heightfield.biomes[0]!),
    moisture: new Float32Array(cells).fill(0.5),
    roadMask: new Float32Array(cells),
    roadSurface: new Uint8Array(cells),
    riverMask: new Float32Array(cells),
    cavePortalMask: new Uint8Array(cells),
  };
  const { step, n } = worldLod0ColumnGrid(heightfield);
  assert.ok(!Number.isInteger(step));
  const variants = [0, 1].map((i) => ({
    design: 'probe' + i,
    grain: [1],
    bounds: [-2, -1, 0, 2, 1, 0] as const,
    canopyClearanceM: null,
    rootFootprint: [0, 0],
    palette: [TREE_BARK_BLOCKS[i]!.side],
    heightM: 2,
    maxRadius: 2,
    cells: [0, -1, 0, 0, 0, 0, 0, 0, -2, 1, 0, 0, 0, 1, 0, 0, 2, 1, 0, 0],
    trunk: [0, 0, 1],
  }));
  const position = [-step / 2, 5, step * 2.5] as const;
  const scatter = { ...treeAt('english_oak', -1, 2), position };
  const observed = new Set<string>();
  for (let seed = 0; seed < 512 && observed.size < 2; seed++) {
    const product = {
      ...base,
      heightfield,
      trees: { english_oak: variants },
      source: { ...base.source, terrain: { ...base.source.terrain, seed } },
      scatters: [scatter],
    };
    const expected = planTreeStamp(product, scatter.asset, -1, 2)!;
    if (expected.yEmbed !== -1 || expected.rotSteps % 2) continue;
    observed.add(expected.variant.design);
    const resolver = new PlacementResolver(heightfield, product);
    const shape = stampGeometry(expected);
    assert.equal(shape.parts!.length, 3);
    assert.ok(shape.parts!.every((p) => p.center[1] === 0));
    assert.equal(
      resolver.reserveAsset('tree', scatter.asset, { position, facingDeg: 0 }, shape, 1),
      null,
    );
    const post = { footprint: [1, 1], pivot: [0, 0, 0], height: 1 } as const;
    const across = resolver.ground([step / 2, position[2]], 0, post);
    assert.match(resolver.reserveGround('across', across, post)!, /occupied by tree/);
    const chunks = [-chunkSize, 0].map((ox) => {
      assert.deepEqual(getChunkBlockProps(product, ox, 0)[0]!.stamp, expected);
      const scratch = ensureChunkColumnScratch(null, n * n);
      scratch.heights.fill(5);
      scratch.tiles.fill(testLayer('moss'));
      const vol = buildChunkVoxelVolume(
        product,
        scratch,
        ox,
        0,
        n,
        step,
        1,
        { minY: 0, maxY: 9 },
        1,
      );
      const before = getLayerWorld(vol, position[0], 3, position[2]);
      stampWorldTrees(vol, product, scratch);
      const bark = TREE_BARK_BLOCKS.find((block) => block.side === expected.variant.palette[0])!;
      assert.notEqual(before, testLayer(bark.side));
      assert.equal(getLayerWorld(vol, position[0], 3, position[2]), testLayer(bark.side));
      assert.equal(scratch.flags[2 * n + (ox === 0 ? 0 : n - 1)]! & 8, 8);
      assert.equal(scratch.flags[2 * n + (ox === 0 ? 1 : n - 3)]! & 8, 0);
      return vol;
    });
    for (const x of [-step / 2, step / 2]) {
      const layers = chunks.map((vol) => getLayerWorld(vol, x, 5, position[2]));
      assert.equal(layers[0], layers[1]);
      assert.ok(layers[0]! >= 0);
    }
  }
  assert.equal(observed.size, 2);
}

// A three-wide off-centre root and a raised leaf must reserve exactly the columns stamped.
import { cellsFor } from '../../src/compiler/world/placement';
import { placementWorldPoint } from '../../src/compiler/world/footprint';
{
  const heightfield = {
    ...base.heightfield,
    heights: base.heightfield.heights.slice().fill(5),
    waterLevel: base.heightfield.waterLevel.slice().fill(-20),
  };
  const variant = {
    design: 'offset',
    palette: [TREE_BARK_BLOCKS[0]!.side, TREE_LEAF_BLOCKS[0]!.name],
    grain: [1, -1],
    heightM: 3,
    maxRadius: 2,
    bounds: [0, 0, 0, 2, 2, 1] as const,
    rootFootprint: [0, 0, 1, 0, 2, 0],
    canopyClearanceM: 2,
    cells: [0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 2, 2, 1, 1],
    trunk: [0, 0, 0, 1, 0, 0, 2, 0, 0],
  };
  const position = [8.5, 5, 8.5] as const;
  const scatter = { ...treeAt('english_oak', 8, 8), position };
  const turns = new Set<number>();
  for (let seed = 0; seed < 512 && turns.size < 3; seed++) {
    const product = {
      ...base,
      heightfield,
      trees: { english_oak: [variant] },
      source: { ...base.source, terrain: { ...base.source.terrain, seed } },
      scatters: [scatter],
    };
    const plan = planTreeStamp(product, scatter.asset, 8, 8)!;
    if (plan.yEmbed || plan.mirrorX || !plan.rotSteps || turns.has(plan.rotSteps)) continue;
    turns.add(plan.rotSteps);
    const pose = { position, facingDeg: plan.rotSteps * 90 };
    const resolver = new PlacementResolver(heightfield, product);
    const post = { footprint: [1, 1], pivot: [0, 0, 0], height: 1 } as const;
    assert.equal(resolver.reserveAsset('tree', scatter.asset, pose, post, 1), null);
    const stamped = stampChunk(product, 0, 0);
    const roots = [
      ...cellsFor(heightfield, {
        ...pose,
        position: placementWorldPoint(pose, [1, 0, 0]),
        footprint: [3, 1],
      }),
    ];
    assert.equal(roots.length, 3);
    const leaf = placementWorldPoint(pose, [2, 2, 1]);
    for (let z = 6; z <= 10; z++)
      for (let x = 6; x <= 10; x++) {
        const root = roots.some((c) => c.x === x + 64 && c.z === z + 64);
        const canopy = x + 0.5 === leaf[0] && z + 0.5 === leaf[2];
        assert.equal(
          getLayerWorld(stamped.vol, x + 0.5, 5, z + 0.5) === testLayer(TREE_BARK_BLOCKS[0]!.side),
          root,
        );
        assert.equal(leafAt(stamped, x, 7, z) > 0, canopy);
        const obstacle = resolver.ground([x + 0.5, z + 0.5], 0, post);
        const error = resolver.reserveGround('post', obstacle, { ...post, height: 3 });
        if (root || canopy) assert.match(error!, /occupied by tree/);
        else assert.equal(error, null);
      }
  }
  assert.deepEqual([...turns].sort(), [1, 2, 3]);
}
