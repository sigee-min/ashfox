import { testStructureCatalog } from '../support/look';
import { compileFurnishedRoom } from '../support/camera';
import { solidBoxFlags } from '../support/interior';
import { cell } from '../support/blocks';

import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BatchStore } from '../../src/compiler/structure/mesh/batch';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type FloorPatternStyle,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { emitInteriorBakedMeshes } from '../../src/compiler/structure/interior/mesh';
import { resolveShellTiles } from '../../src/compiler/structure/interior/shell';
import { emitFloorPattern } from '../../src/compiler/structure/interior/shellFloor';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';
import { virtualLibrarySpecifierFromPath } from '../../src/index';
import { compileDirectoryWorkspace } from '../support/camera';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const makeRoomGrid = (
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
  states: readonly string[],
  fillCell: (x: number, y: number, z: number) => number,
): StructureGrid => {
  const [w, h, d] = [8, 6, 8];
  const voxels = new Int32Array(w * h * d);
  for (let y = 0; y < h; y += 1) {
    for (let z = 0; z < d; z += 1) {
      for (let x = 0; x < w; x += 1) voxels[(y * d + z) * w + x] = fillCell(x, y, z);
    }
  }
  return {
    id: 'cull_room',
    trim: testStructureCatalog.trim,
    dataVersion: 3955,
    size: [w, h, d],
    density: 1,
    seed: 1,
    states: states.map(cell),
    voxels: publishReadonly(voxels),
    customTags: new Array(w * h * d).fill(null),
    customPlacements: [],
    rooms: [],
    floors: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 1,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
    interiors: [
      {
        room_id: room.room_id,
        input: room,
        ir,
        contact_ao_strength: 0.45,
        sun_shafts: [],
        window_panes: [],
        nbt_lowering: {
          data_version: 3955,
          size: [w, h, d],
          palette: ['minecraft:air'],
          blocks: [],
          clearance: {
            min_headroom_b: 4,
            blocked_opening_count: 0,
            passed: true,
          },
        },
        playable_meta: {
          schema_version: 1,
          room_id: room.room_id,
          acoustic_space: 'timber_room',
          hooks: [],
          clear_path_cells: [],
          walkable_ratio: 1,
        },
        audit: {
          schema_version: 1,
          passed: true,
          score: 90,
          grade: 'excellent',
          hard_gates: [],
          submetrics: [],
          metrics: {
            volume_feature_count: 0,
            shell_layer_count: 5,
            light_fixture_count: 0,
            sunlit_opening_count: 0,
            organic_calibration_delta: 0,
            clear_path_ratio: 1,
            min_headroom_b: 4,
            comfortable_headroom_ratio: 1,
            floating_block_count: 0,
            blocked_opening_count: 0,
            playable_hook_count: 0,
          },
        },
        custom_mounts: [],
      },
    ],
  };
};

const baseRoom = (): InteriorRoomInput => ({
  room_id: 'cull_room',
  kind: 'tavern',
  style_dna: {
    arch: 'rustic',
    furn: 'rustic',
    mood: 'warm_hearth',
    organic: 0,
  },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    ceiling: 'flat',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [7, 5, 7],
  openings: [],
  volumes: [],
  seed: 7,
});

const countBatchTris = (batches: BatchStore): number => {
  let tris = 0;
  for (const b of batches.values()) tris += b.indices.length / 3;
  return tris;
};

const hasDownFaceAtY = (batches: BatchStore, yVal: number): boolean => {
  for (const b of batches.values()) {
    const pos = b.positions.toArray();
    const nrm = b.normals.toArray();
    for (let i = 0; i < nrm.length; i += 3) {
      if (nrm[i + 1]! < -0.9 && Math.abs(pos[i + 1]! - yVal) < 1e-4) return true;
    }
  }
  return false;
};

const hasNormalDir = (batches: BatchStore, nx: number, ny: number, nz: number): boolean => {
  for (const b of batches.values()) {
    const nrm = b.normals.toArray();
    for (let i = 0; i < nrm.length; i += 3) {
      if (
        Math.abs(nrm[i]! - nx) < 0.05 &&
        Math.abs(nrm[i + 1]! - ny) < 0.05 &&
        Math.abs(nrm[i + 2]! - nz) < 0.05
      ) {
        return true;
      }
    }
  }
  return false;
};

const makeIr = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]): InteriorSubVoxelIR => ({
  room_id: room.room_id,
  units_per_block: U,
  boxes,
  clear_path_cells: [],
  corbel_blocked_cells: [],
});

const bakeGrid = (grid: StructureGrid, maxY = 6): BatchStore => {
  const batches = new BatchStore();
  emitInteriorBakedMeshes(grid, batches, {}, maxY);
  return batches;
};

const testFloorWallAndOpeningCulling = (): void => {
  const room = baseRoom();
  const states = [
    'minecraft:air',
    'minecraft:oak_planks',
    'minecraft:glass_pane',
    'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]',
    'minecraft:oak_stairs[facing=north,half=bottom]',
    'minecraft:oak_slab[type=bottom]',
  ];

  // 1. Box resting on solid floor (y = 16) + flush against solid north wall (z = 16) -> culls -y and -z.
  const solidLeg: SubVoxelBoxIR = {
    id: 'solid_leg',
    from_16: [32, 16, 16],
    to_16: [40, 32, 24],
    ...solidBoxFlags,
    tile_id: 'oak_planks',
    layer: 'opaque',
  };
  const gridSolid = makeRoomGrid(room, makeIr(room, [solidLeg]), states, (_x, y, z) =>
    y === 0 || z === 0 ? 1 : 0,
  );
  const batchesSolid = bakeGrid(gridSolid);
  assert.equal(countBatchTris(batchesSolid), 8, '4 visible faces = 8 tris (-y and -z culled)');
  assert.equal(hasDownFaceAtY(batchesSolid, 1), false, 'Floor-flush -y face must be culled');
  assert.equal(hasNormalDir(batchesSolid, 0, 0, -1), false, 'Wall-flush -z face must be culled');

  // 2. Rotated chair leg resting on solid floor -> -y face culled; over stairwell air -> preserved.
  const rotLeg: SubVoxelBoxIR = {
    id: 'rot_leg',
    from_16: [48, 16, 48],
    to_16: [52, 28, 52],
    ...solidBoxFlags,
    tile_id: 'oak_planks',
    layer: 'opaque',
    rotation_y_deg: 25,
    pivot_16: [50, 16, 50],
  };
  const bRotSolid = bakeGrid(
    makeRoomGrid(room, makeIr(room, [rotLeg]), states, (_x, y) => (y === 0 ? 1 : 0)),
  );
  assert.equal(hasDownFaceAtY(bRotSolid, 1), false, 'Rotated floor-flush -y face must be culled');

  const bRotHole = bakeGrid(
    makeRoomGrid(room, makeIr(room, [rotLeg]), states, (x, y, z) =>
      y === 0 && !(x === 3 && z === 3) ? 1 : 0,
    ),
  );
  assert.equal(hasDownFaceAtY(bRotHole, 1), true, 'Rotated -y face over stairwell hole must stay');

  // 3. Doorway, window, stair, arch, sunken slab, and cutaway MUST NEVER be culled.
  const wallBox: SubVoxelBoxIR = {
    id: 'trim_against_openings',
    from_16: [32, 16, 16],
    to_16: [48, 32, 20],
    ...solidBoxFlags,
    tile_id: 'oak_planks',
    layer: 'opaque',
  };
  for (const [label, stateIdx] of [
    ['air/arch', 0],
    ['window', 2],
    ['door', 3],
    ['stair', 4],
    ['slab', 5],
  ] as const) {
    const gOpen = makeRoomGrid(room, makeIr(room, [wallBox]), states, (x, y, z) => {
      if (y === 0) return stateIdx === 5 ? 5 : 1;
      if (z === 0 && x === 2 && y === 1) return stateIdx;
      return 0;
    });
    const bOpen = bakeGrid(gOpen);
    assert.equal(
      hasNormalDir(bOpen, 0, 0, -1),
      true,
      `Face against ${label} opening must NEVER be culled`,
    );
    if (stateIdx === 5) {
      assert.equal(hasDownFaceAtY(bOpen, 1), true, 'Face over sunken slab must NEVER be culled');
    }
  }

  // 4. Cutaway: ceiling box top face must NOT be culled when ceiling block is at >= maxY.
  const ceilBox: SubVoxelBoxIR = {
    id: 'ceil_skin',
    from_16: [16, 79.5, 16],
    to_16: [48, 80, 48],
    ...solidBoxFlags,
    tile_id: 'oak_planks',
    layer: 'opaque',
  };
  const gCeil = makeRoomGrid(room, makeIr(room, [ceilBox]), states, (_x, y) => (y === 5 ? 1 : 0));
  const bFull = bakeGrid(gCeil, 6);
  assert.equal(hasNormalDir(bFull, 0, 1, 0), false, 'Ceiling-flush +y face culled in full view');
  const bCut = bakeGrid(gCeil, 5);
  assert.equal(hasNormalDir(bCut, 0, 1, 0), true, 'Ceiling +y face kept when cutaway removes roof');
};

const testFloorPatternCulling = (): void => {
  const room: InteriorRoomInput = { ...baseRoom(), bounds_to: [3, 5, 3] };
  const tiles = resolveShellTiles(testStructureCatalog, 'rustic');
  const bakePattern = (pattern: FloorPatternStyle, cut = new Set<number>()): BatchStore => {
    const ir = makeIr(
      room,
      emitFloorPattern(room.bounds_from, room.bounds_to, pattern, tiles, cut),
    );
    const grid = makeRoomGrid(room, ir, ['minecraft:air', 'minecraft:oak_planks'], (_x, y, z) =>
      y === 0 || z === 0 ? 1 : 0,
    );
    return bakeGrid(grid);
  };

  // Four cells: every gapped plank/tile piece retains five faces, but not its
  // floor-covered underside. Tatami borders lose their touching ends and wall faces.
  for (const [pattern, tris] of [
    ['plank', 160],
    ['tile', 160],
    ['flagstone', 160],
    ['stone_slab', 72],
    ['packed_earth', 20], // Ten uncovered base quads.
    ['tatami', 68],
    ['herringbone', 32], // Retain the intentional thin parquet optimization.
  ] as const) {
    const batches = bakePattern(pattern);
    assert.equal(countBatchTris(batches), tris, pattern);
    for (const sign of [-1, 1]) {
      assert.equal(hasNormalDir(batches, sign, 0, 0), pattern !== 'herringbone', pattern);
      assert.equal(
        hasNormalDir(batches, 0, 0, sign),
        pattern !== 'herringbone' && !(pattern === 'packed_earth' && sign === -1),
        pattern,
      );
    }
  }

  // Grate rails expose their long sides. Flush rails across cell boundaries
  // and against the north wall omit their ends; an open edge or cut exposes them.
  for (const cut of [false, true]) {
    const batches = bakePattern('grate', new Set(cut ? [packCellKey(1, 2)] : []));
    const rails = batches.get('opaque', tiles[0]);
    const normals = rails.normals.toArray();
    const positions = rails.positions.toArray();
    const southEnds: number[] = [];
    for (let i = 0; i < normals.length; i += 12) {
      if (normals[i + 2] === 0) continue;
      assert.equal(normals[i + 2], 1, 'north ends must be hidden');
      southEnds.push(positions[i + 2]!);
    }
    assert.deepEqual(
      southEnds.sort((a, b) => a - b),
      cut ? [-2, -2, -1, -1] : [-1, -1, -1, -1],
    );
    assert.equal(rails.indices.length / 3, cut ? 68 : 88, 'exposed grate rail faces');
  }
};

const testPartitionCulling = (): void => {
  const room = baseRoom();
  const opaquePart: SubVoxelBoxIR = {
    id: 'pt_booth_2',
    from_16: [32, 16, 55],
    to_16: [48, 34, 57],
    ...solidBoxFlags,
    tile_id: 'oak_planks',
    layer: 'opaque',
    semantic_tag: 'partition_booth',
  };
  const glassPart: SubVoxelBoxIR = {
    ...opaquePart,
    id: 'pt_glass_2',
    layer: 'translucent',
    semantic_tag: 'partition_glass_wall',
  };
  const propAgainst: SubVoxelBoxIR = {
    id: 'bench_back',
    from_16: [34, 17, 50],
    to_16: [46, 30, 55],
    ...solidBoxFlags,
    tile_id: 'spruce_planks',
    layer: 'opaque',
  };
  const bOpaque = bakeGrid(
    makeRoomGrid(room, makeIr(room, [opaquePart, propAgainst]), ['minecraft:air'], () => 0),
  );
  const bGlass = bakeGrid(
    makeRoomGrid(room, makeIr(room, [glassPart, propAgainst]), ['minecraft:air'], () => 0),
  );
  assert.ok(
    countBatchTris(bOpaque) < countBatchTris(bGlass),
    'Opaque partition must cull flush prop back face while translucent glass partition must not',
  );
};

const compileTrimRoom = () => {
  const dir = path.resolve(__dirname, '../support/interior');
  const stdDir = path.resolve(__dirname, '../../../../packages/library/std');
  const stdLibs = new Map<string, string>();
  for (const rel of fs.readdirSync(stdDir, { recursive: true }) as string[]) {
    if (!rel.endsWith('.ashfox')) continue;
    const spec = virtualLibrarySpecifierFromPath(`library/std/${rel.replaceAll(path.sep, '/')}`);
    if (spec) stdLibs.set(spec, fs.readFileSync(path.join(stdDir, rel), 'utf8'));
  }
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'cull_bench',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'test_plinth', path: 'test_plinth.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
      {
        name: 'structures',
        root: 'assets/structures',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'trim_room', path: 'trim_room.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/models/test_plinth.ashfox', 'assets/structures/trim_room.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  return compileDirectoryWorkspace(
    cfg,
    [
      {
        path: 'assets/models/test_plinth.ashfox',
        source: fs.readFileSync(path.join(dir, 'assets/models/test_plinth.ashfox'), 'utf8'),
      },
      {
        path: 'assets/structures/trim_room.ashfox',
        source: fs.readFileSync(path.join(dir, 'assets/structures/trim_room.ashfox'), 'utf8'),
      },
    ],
    stdLibs,
  );
};

const testTrimRoomInteriorReductionBand = (): void => {
  const sc = compileTrimRoom();
  assert.equal(sc.ok, true);
  if (!sc.ok) return;
  const room = sc.products.find((p) => p.kind === 'structure');
  assert.ok(room?.kind === 'structure');
  const batches = new BatchStore();
  emitInteriorBakedMeshes(
    room.structure.grid,
    batches,
    room.structure.customModels,
    room.structure.grid.size[1],
  );
  const unculledBatches = new BatchStore();
  const emptyGrid = {
    ...room.structure.grid,
    voxels: publishReadonly(new Int32Array(room.structure.grid.voxels.length)),
  };
  emitInteriorBakedMeshes(
    emptyGrid,
    unculledBatches,
    room.structure.customModels,
    room.structure.grid.size[1],
  );
  const unculledTris = countBatchTris(unculledBatches);
  const culledTris = countBatchTris(batches);
  const reductionPct = ((unculledTris - culledTris) / unculledTris) * 100;
  assert.ok(
    reductionPct >= 15 && reductionPct <= 25,
    `Expected room interior reduction in [15%, 25%], got ${reductionPct.toFixed(2)}% (${unculledTris} -> ${culledTris})`,
  );

  // Also check inline multi-room structure with doorway/window does not over-cull.
  const src = `ashfox 1 structure cull_inline { import "std/asset/furniture/tables" as tables; size = (11b, 7b, 11b); palette { oak = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); glass = glass_pane; } floor f { at = 0b; height = 5b; room r { from = (1b, 1b); size = (9b, 9b); kind = tavern; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; } place d { asset=tables.SpruceDiningTable; at = (4, 1, 4); facing = north; } } } facade r.south { door { at = center; size = (1b, 2b); block = door; } } facade r.north { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } } } }`;
  const inline = compileFurnishedRoom('cull_inline', src);
  const inlineBatches = new BatchStore();
  emitInteriorBakedMeshes(inline.grid, inlineBatches, inline.customModels, inline.grid.size[1]);
  assert.ok(countBatchTris(inlineBatches) > 0);
};

testFloorWallAndOpeningCulling();
testFloorPatternCulling();
testPartitionCulling();
testTrimRoomInteriorReductionBand();
console.log('ashfox interior occluded-face culling tests ok');
