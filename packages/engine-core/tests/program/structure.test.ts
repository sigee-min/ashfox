import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  StructureInputError,
  buildStructureBakedMesh,
  compileDirectoryWorkspace,
  compileStructureUnits,
  decodeStructureNbt,
  exportStructureGltfResolved,
  parseStructureSource,
  virtualLibrarySpecifierFromPath,
  type CompiledModel,
  type StructureSourceUnit,
} from '../../src/index';
import {
  loadShowcaseWorkspaceCached,
  sliceShowcaseWorkspaceCached,
} from '../support/showcasecache';
import { testStructureSource } from '../support/structuresource';

const validator = require('gltf-validator');
const REPO_ROOT = path.resolve(__dirname, '../../../..');

const loadStdLibs = (): Map<string, string> => {
  const stdDir = path.join(REPO_ROOT, 'library/std');
  const out = new Map<string, string>();
  for (const rel of fs.readdirSync(stdDir, { recursive: true }) as string[]) {
    if (!rel.endsWith('.ashfox')) continue;
    const spec = virtualLibrarySpecifierFromPath(`library/std/${rel.replaceAll(path.sep, '/')}`);
    if (spec) out.set(spec, fs.readFileSync(path.join(stdDir, rel), 'utf8'));
  }
  return out;
};
const STD_LIBS = loadStdLibs();

const relativePosix = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const TEST_MOD = `ashfox 1
module deco {
  palette {
    plank = "minecraft:oak_planks";
    bed_h = "minecraft:red_bed[facing=north,part=head]";
    bed_f = "minecraft:red_bed[facing=north,part=foot]";
    chest = "minecraft:chest[facing=north]";
    unused_in_cottage = "minecraft:blue_carpet";
  }
  export prefab SleepSet {
    set { at = (0b, 0b, 0b); block = bed_h; }
    set { at = (1b, 0b, 0b); block = bed_f; }
    set { at = (0b, 0b, 1b); block = chest; }
    set { at = (1b, 0b, 1b); block = plank; }
  }
  export prefab ExtraRug {
    set { at = (0b, 0b, 0b); block = unused_in_cottage; }
  }
}
`;

const LOW_LEVEL_HUT = `ashfox 1
structure test_hut {
  import "./deco.ashfox" as deco;
  size = (9b, 9b, 9b);
  data_version = 3955;
  palette {
    cobble = "minecraft:cobblestone";
    brick = "minecraft:stone_bricks";
    stair = "minecraft:spruce_stairs";
    ridge = "minecraft:spruce_slab[type=bottom]";
    torch = "minecraft:torch";
    door_lo = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
    door_hi = "minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]";
  }
  box { from = (1b, 0b, 1b); to = (7b, 0b, 7b); block = cobble; }
  hollow { from = (1b, 1b, 1b); to = (7b, 5b, 7b); block = brick; }
  carve { from = (2b, 1b, 2b); to = (6b, 5b, 6b); }
  set { at = (4b, 1b, 7b); block = door_lo; }
  set { at = (4b, 2b, 7b); block = door_hi; }
  set { at = (3b, 1b, 3b); block = torch; }
  roof { style = gable; axis = z; from = (1b, 5b, 1b); to = (7b, 8b, 7b); stair = stair; ridge = ridge; gable = brick; }
  place deco.SleepSet { at = (2b, 1b, 2b); rotate = 90; }
}
`;

const testParserAndSemanticDsl = (): void => {
  const unit = parseStructureSource(LOW_LEVEL_HUT, 'hut.ashfox');
  assert.equal(unit.kind, 'structure');
  assert.equal(unit.id, 'test_hut');
  assert.deepEqual(unit.size, [9, 9, 9]);
  assert.equal(unit.density, 2);

  assert.throws(
    () => parseStructureSource('ashfox 1\nstructure bad { size = (1b, 1b); }', 'bad'),
    StructureInputError,
  );

  const semanticSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'showcase/assets/structures/tavern.ashfox'),
    'utf8',
  );
  const sem = parseStructureSource(semanticSrc, 'tavern.ashfox');
  assert.equal([sem.kind, sem.density, sem.seed, sem.params.w].join(','), 'structure,2,404,19');
  assert.equal(sem.palette.stone_brick?.kind, 'mix');
  assert.ok(sem.ops.some((op) => op.op === 'floor'));
  assert.ok(sem.ops.some((op) => op.op === 'staircase'));
  assert.ok(sem.ops.some((op) => op.op === 'roof'));
  assert.ok(sem.ops.some((op) => op.op === 'weathering'));
  assert.ok(sem.ops.some((op) => op.op === 'anchor'));
};

const testLowLevelGridAndHonestBareAudit = (): void => {
  const units = new Map<string, StructureSourceUnit>([
    ['hut.ashfox', parseStructureSource(LOW_LEVEL_HUT, 'hut.ashfox')],
    ['deco.ashfox', parseStructureSource(TEST_MOD, 'deco.ashfox')],
  ]);
  const product = compileStructureUnits('hut.ashfox', units, {}, relativePosix);
  assert.equal(product.audit.passed, false);
  assert.ok(product.audit.score < 70);
  assert.ok(product.grid.states.includes('minecraft:chest[facing=east]'));
  assert.ok(product.grid.states.includes('minecraft:red_bed[facing=east,part=head]'));

  const decoded = decodeStructureNbt(product.nbt);
  assert.equal(decoded.dataVersion, 3955);
  assert.deepEqual(decoded.size, [9, 9, 9]);
  const center = decoded.blocks.find((b) => b.pos[0] === 4 && b.pos[1] === 2 && b.pos[2] === 4);
  assert.ok(center);
  assert.equal(decoded.palette[center.state]?.Name, 'minecraft:air');
};

const compileWallLanternFixture = (): CompiledModel => {
  const fixturePath = path.join(REPO_ROOT, 'showcase/assets/models/wall_lantern.ashfox');
  const fixtureSrc = fs.readFileSync(fixturePath, 'utf8');
  const modelRes = compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'p',
      packages: [
        {
          name: 'p',
          root: 'assets/models',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'wall_lantern', path: 'wall_lantern.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'build' },
      exports: [],
    }),
    [{ path: 'assets/models/wall_lantern.ashfox', source: fixtureSrc }],
    STD_LIBS,
  );
  assert.equal(modelRes.ok, true);
  return (modelRes.products[0] as Extract<(typeof modelRes.products)[number], { kind: 'model' }>)
    .model;
};

const validateGltfBinary = async (
  bytes: Uint8Array,
  requireExt: readonly string[],
): Promise<Record<string, unknown>> => {
  const magic = Buffer.from(bytes).subarray(0, 4).toString('utf8');
  assert.equal(magic, 'glTF');
  const jsonLen = Buffer.from(bytes).readUInt32LE(12);
  const gltf = JSON.parse(Buffer.from(bytes.subarray(20, 20 + jsonLen)).toString('utf8')) as {
    extensionsRequired?: string[];
  };
  assert.deepEqual(gltf.extensionsRequired ?? [], requireExt);
  const report = await validator.validateBytes(bytes, {
    externalResourceFunction: async () => {
      throw new Error('GLB must be self-contained');
    },
  });
  assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues));
  return gltf;
};

const testBakedGreedyInstancingAndHygiene = async (): Promise<void> => {
  const unusedPalette = `ashfox 1
structure s {
  size = (3b, 3b, 3b);
  palette { a = "minecraft:stone"; b = "minecraft:cobblestone"; }
  box { from = (0b, 0b, 0b); to = (2b, 0b, 2b); block = a; }
}`;
  const unusedUnits = new Map([['u.ashfox', parseStructureSource(unusedPalette, 'u.ashfox')]]);
  assert.throws(
    () => compileStructureUnits('u.ashfox', unusedUnits, {}, relativePosix),
    (e: unknown) =>
      e instanceof StructureInputError && e.detail.code === 'structure.unused-palette',
  );

  const pillarModel = compileWallLanternFixture();
  const customSrc = `ashfox 1
structure s {
  import "./wall_lantern.ashfox" as rp;
  size = (7b, 7b, 7b);
  seed = 12;
  density = 2;
  palette {
    stone = "minecraft:stone_bricks";
    stair = "minecraft:oak_stairs";
    fence = "minecraft:oak_fence";
    pillar = asset(rp, "minecraft:lantern[hanging=false]");
  }
  box { from = (0b, 0b, 0b); to = (6b, 0b, 6b); block = stone; }
  walls { from = (0b, 1b, 0b); to = (6b, 4b, 6b); block = stone; }
  set { at = (1b, 1b, 1b); block = pillar; facing = north; }
  set { at = (5b, 1b, 1b); block = pillar; facing = east; }
  set { at = (1b, 1b, 5b); block = pillar; facing = south; }
  set { at = (5b, 1b, 5b); block = pillar; facing = west; }
  set { at = (1b, 1b, 3b); block = fence; }
  set { at = (2b, 1b, 3b); block = fence; }
  set { at = (2b, 2b, 2b); block = stair; facing = east; }
  set { at = (2b, 2b, 3b); block = stair; facing = south; }
  anchor gate : std.road { at = (3b, 0b, 6b); facing = south; pool = "v:road"; target = "join"; }
}`;
  const built = compileStructureUnits(
    's.ashfox',
    new Map([['s.ashfox', parseStructureSource(customSrc, 's.ashfox')]]),
    { 's.ashfox#rp': pillarModel },
    relativePosix,
  );
  assert.ok(built.bakedMesh.rawFaceCount > built.bakedMesh.mergedQuadCount);
  const rotations = (mesh: typeof built.bakedMesh) => mesh.instances.map((i) => i.rotation);
  assert.deepEqual(rotations(built.bakedMesh), [0, 270, 180, 90]);
  assert.ok(built.lodLevels);
  assert.deepEqual(rotations(built.lodLevels.lod1), [0, 270, 180, 90]);
  assert.equal(built.lodLevels.lod2.instances.length, 0);
  const mountSrc = `ashfox 1 structure mounted { import "./wall_lantern.ashfox" as rp; size = (9b, 7b, 9b); palette { stone = "minecraft:stone_bricks"; lamp = asset(rp, "minecraft:lantern[hanging=false]"); }
  floor f { y = 0b; height = 5b; room r { from = (1b, 1b); size = (7b, 7b); kind = living; floor = stone; wall = stone; ceiling = stone; interior { dna { arch = rustic; organic = 0; }
  mount a { asset = lamp; at = (3, 1, 3); facing = east; rotation_deg = 90; } mount b { asset = lamp; at = (5, 1, 5); facing = north; rotation_deg = -90; } } } } }`;
  const mounted = compileStructureUnits(
    's.ashfox',
    new Map([['s.ashfox', parseStructureSource(mountSrc, 's.ashfox')]]),
    { 's.ashfox#rp': pillarModel },
    relativePosix,
  );
  assert.deepEqual(rotations(mounted.bakedMesh), [180, 90]);
  assert.ok(
    built.grid.states.some((s) => s.includes('minecraft:oak_fence') && s.includes('east=true')),
  );
  assert.ok(
    built.grid.states.some((s) => s.includes('shape=outer_') || s.includes('shape=inner_')),
  );

  const nbt = decodeStructureNbt(built.nbt);
  assert.ok(nbt.palette.some((e) => e.Name === 'minecraft:jigsaw'));
  assert.ok(nbt.blocks.some((b) => nbt.palette[b.state]?.Name === 'minecraft:jigsaw'));

  const cutMesh = buildStructureBakedMesh(
    built.grid,
    built.lighting,
    { 's.ashfox#rp': pillarModel },
    { cutawayY: 2 },
  );
  assert.ok(cutMesh.mergedQuadCount < built.bakedMesh.mergedQuadCount);
  assert.ok(built.bakedMesh.textures.struct_atlas_opaque);
  assert.ok(built.bakedMesh.textures.struct_atlas_cutout);
  const atlasBatches = built.bakedMesh.batches.filter((b) =>
    b.textureId.startsWith('struct_atlas_'),
  );
  assert.ok(atlasBatches.length <= 3 && atlasBatches.length >= 2);
  for (const batch of atlasBatches) {
    for (const uv of batch.uvs) assert.ok(uv >= 0 && uv <= 1, `atlas UV out of [0,1]: ${uv}`);
  }
  const stubNodes = Object.values(built.document.scene.nodes);
  assert.ok(stubNodes.length <= 8);
  assert.ok(stubNodes.every((n) => n.kind === 'bone'));
  for (const tex of Object.values(built.bakedMesh.textures)) {
    assert.ok(
      tex.raster && Object.isFrozen(tex.raster) && Object.isFrozen(tex.raster.canvasDetails),
    );
  }

  {
    const req = ['KHR_mesh_quantization', 'EXT_meshopt_compression'] as const;
    const bundle = await exportStructureGltfResolved(built, 's', testStructureSource('s'));
    const glbFile = bundle.files.find((f) => f.path === 's.glb');
    const metaFile = bundle.files.find((f) => f.path === 's.structure.json');
    assert.ok(glbFile?.kind === 'binary' && metaFile?.kind === 'json');
    const gltf = (await validateGltfBinary(glbFile.data, req)) as {
      accessors?: { count: number }[];
      nodes: {
        name?: string;
        children?: number[];
        extras?: { ashfoxRole?: string; cullDistanceM?: number; castShadowInWorld?: boolean };
        extensions?: { EXT_mesh_gpu_instancing?: { attributes: { TRANSLATION: number } } };
      }[];
    };
    const interiorNode = gltf.nodes.find((n) => n.name === 's_interior_props');
    assert.ok(interiorNode, 'structure GLB exports explicit *_interior_props node');
    assert.equal(interiorNode.extras?.ashfoxRole, 'interior_props');
    assert.equal(interiorNode.extras?.cullDistanceM, 64);
    assert.equal(interiorNode.extras?.castShadowInWorld, false);
    const interiorChildNames = (interiorNode.children ?? []).map((i) => gltf.nodes[i]?.name ?? '');
    assert.ok(
      !interiorChildNames.some((n) => n === 's_mesh'),
      'interior_props must never duplicate exterior shell node',
    );
    const instanced = gltf.nodes.map(
      (n) => n.extensions?.EXT_mesh_gpu_instancing?.attributes.TRANSLATION,
    );
    const maxInst = Math.max(
      0,
      ...instanced.map((i) => (i === undefined ? 0 : (gltf.accessors?.[i]?.count ?? 0))),
    );
    assert.ok(maxInst >= 4, `expected >= 4 GPU-instanced props, got ${maxInst}`);
  }
};

const testCanonicalWorkspaceShowcases = (): void => {
  // Every showcase structure entry compiles; unrelated models, worlds and media do not.
  const structures = (
    JSON.parse(loadShowcaseWorkspaceCached().cfg) as {
      packages: { name: string; manifest: { entries: { name: string }[] } }[];
    }
  ).packages
    .find((pkg) => pkg.name === 'structures')!
    .manifest.entries.map((entry) => entry.name);
  const compiled = sliceShowcaseWorkspaceCached({ structures });
  const structs = compiled.products.filter(
    (p): p is Extract<typeof p, { kind: 'structure' }> => p.kind === 'structure',
  );
  assert.ok(structs.length >= 3);
  for (const product of structs) {
    assert.equal(product.structure.audit.passed, true, product.entry.entryName);
    assert.ok(product.structure.audit.score >= 85, product.entry.entryName);
    assert.equal(product.structure.audit.grade, 'excellent');
    const weak = (product.structure.interiorAudits ?? []).filter((a) => !a.passed || a.score < 85);
    assert.deepEqual(weak, [], product.entry.entryName);
    assert.ok(product.structure.bakedMesh.batches.length > 0);
    assert.ok(product.structure.playableMeta.colliders.length > 0);
    const isTree = product.structure.audit.profile === 'tree';
    assert.ok(isTree || product.structure.playableMeta.zones.length > 0);
  }
  const byName = new Map(structs.map((p) => [p.entry.entryName, p] as const));
  for (const k of ['tavern', 'blacksmith', 'timber_house']) {
    const p = byName.get(k);
    assert.ok(p?.kind === 'structure' && (p.structure.interiorAudits?.length ?? 0) >= 1, k);
  }
  const [tavern, smith, townhouse] = [
    byName.get('tavern')!,
    byName.get('blacksmith')!,
    byName.get('timber_house')!,
  ];
  if (tavern.kind === 'structure') {
    assert.deepEqual(tavern.structure.grid.size, [19, 22, 17]);
    assert.ok(tavern.structure.bakedMesh.batches.length <= 24);
  }
  if (smith.kind === 'structure') {
    assert.deepEqual(smith.structure.grid.size, [16, 19, 15]);
  }
  if (townhouse.kind === 'structure') {
    assert.deepEqual(townhouse.structure.grid.size, [14, 25, 13]);
    assert.ok(townhouse.structure.hooks?.anchors.length);
  }
};

const testSkyFloodAndLightDescriptors = (): void => {
  const src = `ashfox 1
structure lit_canopy {
  size = (7b, 6b, 7b);
  palette {
    stone = "minecraft:stone_bricks";
    leaves = "minecraft:oak_leaves";
    torch = "minecraft:torch";
    soul = "minecraft:soul_lantern[hanging=false]";
  }
  box { from = (0b, 0b, 0b); to = (6b, 0b, 6b); block = stone; }
  box { from = (1b, 4b, 1b); to = (5b, 4b, 5b); block = leaves; }
  set { at = (1b, 1b, 1b); block = torch; }
  set { at = (5b, 1b, 5b); block = soul; }
  set { at = (3b, 1b, 3b); block = torch; }
}`;
  const built = compileStructureUnits(
    'lit.ashfox',
    new Map([['lit.ashfox', parseStructureSource(src, 'lit.ashfox')]]),
    {},
    relativePosix,
  );
  assert.ok(built.lighting.sky[(3 * 7 + 2) * 7 + 3]! >= 200);
  // Emissive blocks become runtime light descriptors, never baked vertex light.
  const got = `${Object.keys(built.lighting)}|${built.playableMeta.lights.map((l) => l.kind)}`;
  assert.equal(got, 'size,sky|torch,torch,soul_lantern');
};

const testPlacedSemanticRooms = (): void => {
  const src = `ashfox 1
structure placed_rooms {
  size = (24b, 10b, 24b);
  palette {
    stone = "minecraft:stone_bricks";
    plank = "minecraft:oak_planks";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  prefab HutA {
    floor f0 {
      y = 0b; height = 4b;
      room main_a { from = (1b, 1b); size = (5b, 5b); kind = living; plinth = stone; floor = plank; wall = stone; ceiling = plank; }
      facade main_a.south {
        door { at = center; width = 1b; height = 2b; block = door; }
      }
    }
  }
  prefab HutB {
    floor f1 {
      y = 0b; height = 4b;
      room main_b { from = (0b, 0b); size = (4b, 6b); kind = living; plinth = stone; floor = plank; wall = stone; ceiling = plank; }
      facade main_b.south {
        door { at = center; width = 1b; height = 2b; block = door; }
      }
    }
  }
  place HutA { at = (10b, 0b, 10b); rotate = 0; }
  place HutB { at = (8b, 1b, 2b); rotate = 90; }
}`;
  const built = compileStructureUnits(
    'placed.ashfox',
    new Map([['placed.ashfox', parseStructureSource(src, 'placed.ashfox')]]),
    {},
    relativePosix,
  );
  const roomA = built.grid.rooms.find((r) => r.name === 'main_a')!;
  assert.deepEqual(roomA.from, [11, 0, 11]);
  assert.deepEqual(roomA.to, [15, 4, 15]);
  const [w, _h, d] = built.grid.size;
  const doorIdx = (1 * d + 15) * w + 13;
  assert.ok(built.grid.states[built.grid.voxels[doorIdx]!]?.startsWith('minecraft:oak_door'));

  const roomB = built.grid.rooms.find((r) => r.name === 'main_b')!;
  assert.deepEqual(roomB.from, [3, 1, 2]);
  assert.deepEqual(roomB.to, [8, 5, 5]);
  assert.equal(built.grid.openings.find((o) => o.room === 'main_b')?.wall, 'west');
};

const testMassingOctagonSpireAndValleys = (): void => {
  const src = `ashfox 1
structure massing_test {
  size = (15b, 22b, 15b);
  palette { stone = "minecraft:stone_bricks"; plank = "minecraft:oak_planks"; timber = "minecraft:spruce_log[axis=y]"; stair = "minecraft:deepslate_brick_stairs"; ridge = "minecraft:deepslate_brick_slab[type=bottom]"; glass = "minecraft:glass_pane"; sill = "minecraft:spruce_slab[type=top]"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; }
  floor f0 { y = 0b; height = 4b;
    room base { from = (2b, 2b); size = (9b, 9b); kind = tower; shape = octagon; plinth = stone; floor = plank; wall = stone; frame = timber; ceiling = plank; }
    facade base.south {
      door { at = 3b; width = 1b; height = 2b; block = door; }
      arcade { at = 0b; width = 2b; height = 3b; frame = timber; lintel = sill; }
    }
    facade base.east {
      bay_window { at = center; width = 3b; height = 2b; y_offset = 1b; glass = glass; frame = timber; sill = sill; lintel = sill; }
    }
  }
  floor f1 {
    y = 4b; height = 4b; jetty = 1b;
    room top { from = (2b, 2b); size = (9b, 9b); kind = tower; shape = octagon; floor = plank; wall = stone; frame = timber; ceiling = stone; }
  }
  roof { on = top; style = spire; axis = x; overhang = 0b; pitch = steep; stair = stair; ridge = ridge; gable = stone; battlement = true; }
  roof { from = (3b, 12b, 3b); to = (9b, 18b, 9b); style = gable; axis = z; stair = stair; ridge = ridge; gable = stone; }
}`;
  const built = compileStructureUnits(
    'm.ashfox',
    new Map([['m.ashfox', parseStructureSource(src, 'm.ashfox')]]),
    {},
    relativePosix,
  );
  assert.equal(built.grid.rooms[0]?.shape, 'octagon');
  assert.equal(built.grid.floors[1]?.jetty?.south, 1);
  assert.deepEqual(built.grid.rooms[1]?.from, [1, 4, 1]);
  assert.deepEqual(built.grid.rooms[1]?.to, [11, 8, 11]);
  assert.ok(built.grid.openings.some((o) => o.kind === 'bay_window'));
  assert.ok(built.grid.openings.some((o) => o.kind === 'arcade'));
  assert.deepEqual(built.grid.openings.find((o) => o.kind === 'door')?.from, [7, 1, 10]);
  assert.ok(built.grid.states.some((s) => s.includes('minecraft:lantern')));
  const [w, _h, d] = built.grid.size;
  assert.equal(built.grid.voxels[(0 * d + 2) * w + 2], -1);
};

const main = async (): Promise<void> => {
  testParserAndSemanticDsl();
  testLowLevelGridAndHonestBareAudit();
  await testBakedGreedyInstancingAndHygiene();
  testSkyFloodAndLightDescriptors();
  testPlacedSemanticRooms();
  testMassingOctagonSpireAndValleys();
  testCanonicalWorkspaceShowcases();
  console.log('ashfox structure compiler tests ok');
};
const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
