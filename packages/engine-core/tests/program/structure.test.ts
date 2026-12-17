import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  StructureInputError,
  buildStructureBakedMesh,
  compileStructureUnits,
  decodeStructureNbt,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';
import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { literal } from '../support/blocks';
import { testStructureCatalog, testSurfaceCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { compileTestModels } from '../support/propbundle';
import {
  loadShowcaseWorkspaceCached,
  sliceShowcaseWorkspaceCached,
} from '../support/showcasecache';
import { testStructureSource } from '../support/structuresource';
import { compileStruct } from './structfixture';

const validator = require('gltf-validator');
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const relativePosix = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const TEST_MOD = `ashfox 1\nmodule deco { palette { plank = oak_planks; bed_h = red_bed(facing = north, part = head); bed_f = red_bed(facing = north, part = foot); chest = chest(facing = north); unused_in_cottage = blue_carpet; } export prefab SleepSet { set { at = (0b, 0b, 0b); block = bed_h; } set { at = (1b, 0b, 0b); block = bed_f; } set { at = (0b, 0b, 1b); block = chest; } set { at = (1b, 0b, 1b); block = plank; } } export prefab ExtraRug { set { at = (0b, 0b, 0b); block = unused_in_cottage; } } }`;
const LOW_LEVEL_HUT = `ashfox 1\nstructure test_hut { import "./deco.ashfox" as deco; size = (9b, 9b, 9b); outputs { java_structure data_version = 3955; glb; } palette { cobble = cobblestone; brick = stone_bricks; stair = spruce_stairs; ridge = spruce_slab(type = bottom); torch = torch; door_lo = oak_door(facing = north, half = lower, hinge = left, open = false); door_hi = oak_door(facing = north, half = upper, hinge = left, open = false); } box { from = (1b, 0b, 1b); to = (7b, 0b, 7b); block = cobble; } hollow { from = (1b, 1b, 1b); to = (7b, 5b, 7b); block = brick; } carve { from = (2b, 1b, 2b); to = (6b, 5b, 6b); } set { at = (4b, 1b, 7b); block = door_lo; } set { at = (4b, 2b, 7b); block = door_hi; } set { at = (3b, 1b, 3b); block = torch; } roof { style = gable; axis = z; from = (1b, 5b, 1b); to = (7b, 8b, 7b); stair = stair; ridge = ridge; gable = brick; } place deco.SleepSet { at = (2b, 1b, 2b); rotate = 90; } }`;

const validateGltfBinary = async (bytes: Uint8Array, requireExt: readonly string[]) => {
  assert.equal(Buffer.from(bytes).subarray(0, 4).toString('utf8'), 'glTF');
  const gltf = JSON.parse(
    Buffer.from(bytes.subarray(20, 20 + Buffer.from(bytes).readUInt32LE(12))).toString('utf8'),
  ) as { extensionsRequired?: string[] };
  assert.deepEqual(gltf.extensionsRequired ?? [], requireExt);
  const report = await validator.validateBytes(bytes, {
    externalResourceFunction: async () => {
      throw new Error('GLB must be self-contained');
    },
  });
  assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues));
  return gltf;
};

registerTest(
  (async () => {
    // 1. Parser & semantic DSL
    const unit = parseStructureSource(LOW_LEVEL_HUT, 'hut.ashfox');
    assert.deepEqual(
      [unit.kind, unit.id, unit.size, unit.density],
      ['structure', 'test_hut', [9, 9, 9], 2],
    );
    assert.throws(
      () => parseStructureSource('ashfox 1\nstructure bad { size = (1b, 1b); }', 'bad'),
      StructureInputError,
    );
    const semSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'docs/showcase/assets/structures/cliff_archive.ashfox'),
      'utf8',
    );
    const sem = parseStructureSource(
      semSrc
        .replace('seed =', 'params { w = 13; } seed =')
        .replace(
          /}\s*$/,
          'weathering { rust_streak { target = wall; into = accent; rate = 10%; length = 2b; } } }',
        ),
      'cliff_archive.ashfox',
    );
    assert.equal([sem.kind, sem.density, sem.seed, sem.params.w].join(','), 'structure,2,992,13');
    assert.equal(sem.palette.base?.kind, 'mix');
    for (const op of ['floor', 'staircase', 'roof', 'weathering', 'anchor'])
      assert.ok(
        sem.ops.some((o) => o.op === op),
        op,
      );

    // 2. Low-level grid, NBT & honest bare audit
    const product = compileStructureUnits(
      testStructureCatalog,
      'hut.ashfox',
      new Map<string, StructureSourceUnit>([
        ['hut.ashfox', parseStructureSource(LOW_LEVEL_HUT, 'hut.ashfox')],
        ['deco.ashfox', parseStructureSource(TEST_MOD, 'deco.ashfox')],
      ]),
      {},
      relativePosix,
    );
    assert.ok(!product.audit.passed && product.audit.score < 70);
    const states = product.grid.states.map(literal);
    assert.ok(
      states.includes('minecraft:chest[facing=east]') &&
        states.includes('minecraft:red_bed[facing=east,part=head]'),
    );
    const decoded = decodeStructureNbt(exportStructureNbt(product));
    assert.deepEqual([decoded.dataVersion, decoded.size], [3955, [9, 9, 9]]);
    const center = decoded.blocks.find((b) => b.pos[0] === 4 && b.pos[1] === 2 && b.pos[2] === 4);
    assert.ok(center && decoded.palette[center.state]?.Name === 'minecraft:air');

    // 3. Baked greedy meshing, GPU instancing, cutaway, atlas UVs & unused-palette hygiene
    assert.throws(
      () =>
        compileStruct(
          'ashfox 1\nstructure s { size = (3b, 3b, 3b); palette { a = stone; b = cobblestone; } box { from = (0b, 0b, 0b); to = (2b, 0b, 2b); block = a; } }',
          'u.ashfox',
        ),
      (e: unknown) =>
        e instanceof StructureInputError && e.detail.code === 'structure.unused-palette',
    );
    const { model: pillarModel, assetProfile } = compileTestModels(['wall_lantern']).get(
      'wall_lantern',
    )!;
    const customSrc = `ashfox 1\nstructure s { import "./wall_lantern.ashfox" as rp; size = (7b, 7b, 7b); seed = 12; density = 2; palette { stone = stone_bricks; stair = oak_stairs; fence = oak_fence; pillar = asset(rp, lantern(hanging = false)); } box { from = (0b, 0b, 0b); to = (6b, 0b, 6b); block = stone; } walls { from = (0b, 1b, 0b); to = (6b, 4b, 6b); block = stone; } set { at = (1b, 1b, 1b); block = pillar; facing = north; } set { at = (5b, 1b, 1b); block = pillar; facing = east; } set { at = (1b, 1b, 5b); block = pillar; facing = south; } set { at = (5b, 1b, 5b); block = pillar; facing = west; } set { at = (1b, 1b, 3b); block = fence; } set { at = (2b, 1b, 3b); block = fence; } set { at = (2b, 2b, 2b); block = stair; facing = east; } set { at = (2b, 2b, 3b); block = stair; facing = south; } anchor gate : std.road { at = (3b, 0b, 6b); facing = south; pool = "v:road"; target = "join"; } }`;
    const built = compileStructureUnits(
      testStructureCatalog,
      's.ashfox',
      new Map([['s.ashfox', parseStructureSource(customSrc, 's.ashfox')]]),
      { 's.ashfox#rp': pillarModel },
      relativePosix,
    );
    assert.ok(built.bakedMesh.rawFaceCount > built.bakedMesh.mergedQuadCount && built.lodLevels);
    const rots = (m: typeof built.bakedMesh) => m.instances.map((i) => i.rotation);
    assert.deepEqual(
      [rots(built.bakedMesh), rots(built.lodLevels.lod1), built.lodLevels.lod2.instances.length],
      [[0, 270, 180, 90], [0, 270, 180, 90], 0],
    );
    const mountSrc = `ashfox 1\nstructure mounted { import "./wall_lantern.ashfox" as rp; size = (9b, 7b, 9b); palette { stone = stone_bricks; } floor f { at = 0b; height = 5b; room r { from = (1b, 1b); size = (7b, 7b); kind = living; floor = stone; wall = stone; ceiling = stone; interior { dna { arch = rustic; organic = 0; } place a { asset = rp; at = (3, 1, 3); facing = east; rotate = 90; } place b { asset = rp; at = (5, 1, 5); facing = north; rotate = -90; } } } } }`;
    const mounted = compileStructureUnits(
      { ...testStructureCatalog, profiles: new Map([['s.ashfox#rp', assetProfile]]) },
      's.ashfox',
      new Map([['s.ashfox', parseStructureSource(mountSrc, 's.ashfox')]]),
      { 's.ashfox#rp': pillarModel },
      relativePosix,
    );
    assert.deepEqual(rots(mounted.bakedMesh), [180, 90]);
    const builtStates = built.grid.states.map(literal);
    assert.ok(
      builtStates.some((s) => s.includes('minecraft:oak_fence') && s.includes('east=true')),
    );
    assert.ok(builtStates.some((s) => s.includes('shape=outer_') || s.includes('shape=inner_')));
    const nbt = decodeStructureNbt(exportStructureNbt(built));
    assert.ok(
      nbt.palette.some((e) => e.Name === 'minecraft:jigsaw') &&
        nbt.blocks.some((b) => nbt.palette[b.state]?.Name === 'minecraft:jigsaw'),
    );
    assert.ok(
      buildStructureBakedMesh(
        testSurfaceCatalog,
        built.grid,
        built.lighting,
        { 's.ashfox#rp': pillarModel },
        { cutawayY: 2 },
      ).mergedQuadCount < built.bakedMesh.mergedQuadCount,
    );
    assert.ok(
      built.bakedMesh.textures.struct_atlas_opaque && built.bakedMesh.textures.struct_atlas_cutout,
    );
    const atlasBatches = built.bakedMesh.batches.filter((b) =>
      b.textureId.startsWith('struct_atlas_'),
    );
    assert.ok(atlasBatches.length >= 2 && atlasBatches.length <= 3);
    for (const b of atlasBatches) for (const uv of b.uvs) assert.ok(uv >= 0 && uv <= 1);
    const stubNodes = Object.values(built.document.scene.nodes);
    assert.ok(stubNodes.length <= 8 && stubNodes.every((n) => n.kind === 'bone'));
    for (const t of Object.values(built.bakedMesh.textures))
      assert.ok(t.raster && Object.isFrozen(t.raster) && Object.isFrozen(t.raster.canvasDetails));

    const bundle = await exportStructureGltfResolved(built, 's', testStructureSource('s'));
    const glbFile = bundle.files.find((f) => f.path === 's.glb'),
      metaFile = bundle.files.find((f) => f.path === 's.structure.json');
    assert.ok(glbFile?.kind === 'binary' && metaFile?.kind === 'json');
    const gltf = (await validateGltfBinary(glbFile.data, [
      'KHR_mesh_quantization',
      'EXT_meshopt_compression',
    ])) as {
      accessors?: { count: number }[];
      nodes: {
        name?: string;
        children?: number[];
        extras?: { ashfoxRole?: string; cullDistanceM?: number; castShadowInWorld?: boolean };
        extensions?: { EXT_mesh_gpu_instancing?: { attributes: { TRANSLATION: number } } };
      }[];
    };
    const interiorNode = gltf.nodes.find((n) => n.name === 's_interior_props');
    assert.ok(
      interiorNode &&
        interiorNode.extras?.ashfoxRole === 'interior_props' &&
        interiorNode.extras.cullDistanceM === 64 &&
        interiorNode.extras.castShadowInWorld === false,
    );
    assert.ok(!(interiorNode.children ?? []).some((i) => gltf.nodes[i]?.name === 's_mesh'));
    const maxInst = Math.max(
      0,
      ...gltf.nodes.map((n) => {
        const idx = n.extensions?.EXT_mesh_gpu_instancing?.attributes.TRANSLATION;
        return idx === undefined ? 0 : (gltf.accessors?.[idx]?.count ?? 0);
      }),
    );
    assert.ok(maxInst >= 4);

    // 4. Sky flood & runtime light descriptors
    const lit = compileStruct(
      'ashfox 1\nstructure lit_canopy { size = (7b, 6b, 7b); palette { stone = stone_bricks; leaves = oak_leaves; torch = torch; soul = soul_lantern(hanging = false); } box { from = (0b, 0b, 0b); to = (6b, 0b, 6b); block = stone; } box { from = (1b, 4b, 1b); to = (5b, 4b, 5b); block = leaves; } set { at = (1b, 1b, 1b); block = torch; } set { at = (5b, 1b, 5b); block = soul; } set { at = (3b, 1b, 3b); block = torch; } }',
      'lit.ashfox',
    );
    assert.ok(lit.lighting.sky[(3 * 7 + 2) * 7 + 3]! >= 200);
    assert.equal(
      `${Object.keys(lit.lighting)}|${lit.playableMeta.lights.map((l) => l.kind)}`,
      'size,sky|torch,torch,soul_lantern',
    );

    // 5. Placed semantic rooms & rotation
    const placed = compileStruct(
      'ashfox 1\nstructure placed_rooms { size = (24b, 10b, 24b); palette { stone = stone_bricks; plank = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); } prefab HutA { floor f0 { at = 0b; height = 4b; room main_a { from = (1b, 1b); size = (5b, 5b); kind = living; plinth = stone; floor = plank; wall = stone; ceiling = plank; } facade main_a.south { door { at = center; size = (1b, 2b); block = door; } } } } prefab HutB { floor f1 { at = 0b; height = 4b; room main_b { from = (0b, 0b); size = (4b, 6b); kind = living; plinth = stone; floor = plank; wall = stone; ceiling = plank; } facade main_b.south { door { at = center; size = (1b, 2b); block = door; } } } } place HutA { at = (10b, 0b, 10b); rotate = 0; } place HutB { at = (8b, 1b, 2b); rotate = 90; } }',
      'placed.ashfox',
    );
    const roomA = placed.grid.rooms.find((r) => r.name === 'main_a')!,
      roomB = placed.grid.rooms.find((r) => r.name === 'main_b')!;
    assert.deepEqual(
      [roomA.from, roomA.to, roomB.from, roomB.to],
      [
        [11, 0, 11],
        [15, 4, 15],
        [3, 1, 2],
        [8, 5, 5],
      ],
    );
    const [pw, , pd] = placed.grid.size;
    assert.ok(
      literal(placed.grid.states[placed.grid.voxels[(1 * pd + 15) * pw + 13]!]!)?.startsWith(
        'minecraft:oak_door',
      ),
    );
    assert.equal(placed.grid.openings.find((o) => o.room === 'main_b')?.wall, 'west');

    // 6. Octagon massing, spire & valleys
    const mass = compileStruct(
      'ashfox 1\nstructure massing_test { size = (15b, 22b, 15b); palette { stone = stone_bricks; plank = oak_planks; timber = spruce_log(axis = y); stair = deepslate_brick_stairs; ridge = deepslate_brick_slab(type = bottom); glass = glass_pane; sill = spruce_slab(type = top); door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f0 { at = 0b; height = 4b; room base { from = (2b, 2b); size = (9b, 9b); kind = tower; shape = octagon; plinth = stone; floor = plank; wall = stone; frame = timber; ceiling = plank; } facade base.south { door { at = 3b; size = (1b, 2b); block = door; } arcade { at = 0b; size = (2b, 3b); frame = timber; lintel = sill; } } facade base.east { bay_window { at = center; size = (3b, 2b); y_offset = 1b; glass = glass; frame = timber; sill = sill; lintel = sill; } } } floor f1 { at = 4b; height = 4b; jetty = 1b; room top { from = (2b, 2b); size = (9b, 9b); kind = tower; shape = octagon; floor = plank; wall = stone; frame = timber; ceiling = stone; } } roof { on = top; style = spire; axis = x; overhang = 0b; pitch = steep; stair = stair; ridge = ridge; gable = stone; battlement = true; } roof { from = (3b, 12b, 3b); to = (9b, 18b, 9b); style = gable; axis = z; stair = stair; ridge = ridge; gable = stone; } }',
      'm.ashfox',
    );
    assert.deepEqual(
      [
        mass.grid.rooms[0]?.shape,
        mass.grid.floors[1]?.jetty?.south,
        mass.grid.rooms[1]?.from,
        mass.grid.rooms[1]?.to,
        mass.grid.openings.find((o) => o.kind === 'door')?.from,
      ],
      ['octagon', 1, [1, 4, 1], [11, 8, 11], [7, 1, 10]],
    );
    assert.ok(
      mass.grid.openings.some((o) => o.kind === 'bay_window') &&
        mass.grid.openings.some((o) => o.kind === 'arcade') &&
        mass.grid.states.map(literal).some((s) => s.includes('minecraft:lantern')),
    );
    assert.equal(mass.grid.voxels[(0 * mass.grid.size[2] + 2) * mass.grid.size[0] + 2], -1);

    // 7. Showcase workspace structures
    const structures = (
      JSON.parse(loadShowcaseWorkspaceCached().cfg) as {
        packages: { name: string; manifest: { entries: { name: string }[] } }[];
      }
    ).packages
      .find((p) => p.name === 'structures')!
      .manifest.entries.map((e) => e.name);
    const structs = sliceShowcaseWorkspaceCached({ structures }).products.filter(
      (p): p is Extract<typeof p, { kind: 'structure' }> => p.kind === 'structure',
    );
    assert.ok(structs.length >= 3);
    for (const p of structs) {
      assert.ok(
        p.structure.audit.passed &&
          p.structure.audit.score >= 85 &&
          p.structure.audit.grade === 'excellent',
        p.entry.entryName,
      );
      assert.deepEqual(
        (p.structure.interiorAudits ?? []).filter((a) => !a.passed || a.score < 85),
        [],
        p.entry.entryName,
      );
      assert.ok(
        p.structure.bakedMesh.batches.length > 0 &&
          p.structure.playableMeta.colliders.length > 0 &&
          (p.structure.audit.profile === 'tree' || p.structure.playableMeta.zones.length > 0),
      );
    }
    const byName = new Map(structs.map((p) => [p.entry.entryName, p.structure] as const));
    for (const k of ['cliff_archive', 'kiln_hall', 'tidal_observatory'])
      assert.ok((byName.get(k)?.interiorAudits?.length ?? 0) >= 1, k);
    assert.deepEqual(byName.get('cliff_archive')!.grid.size, [13, 24, 18]);
    assert.ok(byName.get('cliff_archive')!.bakedMesh.batches.length <= 24);
    assert.deepEqual(byName.get('kiln_hall')!.grid.size, [17, 24, 14]);
    assert.deepEqual(byName.get('tidal_observatory')!.grid.size, [13, 24, 14]);
    assert.ok(byName.get('tidal_observatory')!.hooks?.anchors.length);
    console.log('ashfox structure compiler tests ok');
  })(),
);
