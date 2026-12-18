import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compileModelGlbBytes, decodeStructureNbt } from '@ashfox/engine-core';
import { extractModelGlbMeta } from '../../src/observe/operations';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';
import {
  commandOutput,
  exportSpec,
  pkgSpec,
  showcaseSource,
  withTempDir,
  writeFiles,
  writeWorkspace,
} from './support/observecheck';

const HERON = showcaseSource('models/tideline_heron.ashfox');

const parseGlbJson = (bytes: Uint8Array) => {
  assert.equal(Buffer.from(bytes).subarray(0, 4).toString('utf8'), 'glTF');
  const len = Buffer.from(bytes).readUInt32LE(12);
  return JSON.parse(Buffer.from(bytes.subarray(20, 20 + len)).toString('utf8')) as {
    nodes: { name?: string }[];
    extras?: { ashfox?: { hooks?: { anchors: unknown[]; cues: unknown[] } } };
  };
};

const outpostStructSource = `ashfox 1
structure outpost {
  import "std/structure/arrangement/groups" as groups;
  import "std/asset/furniture/single_bed" as bed;
  import "std/asset/furniture/nightstand" as bedside;
  import "std/asset/furniture/writing_desk" as writing;
  import "std/asset/furniture/oak_chair" as seat;
  import "std/asset/furniture/desk_lamp" as lamp;
  import "std/asset/furniture/pendant" as pendant;
  import "../module/br_rules.ashfox" as br;
  density = 2; seed = 77; size = (9b, 13b, 9b);
  palette {
    cobble = mix(cobblestone * 70%, mossy_cobblestone * 30%); moss_cobble = mossy_cobblestone;
    plaster = mix(white_terracotta * 85%, calcite * 15%); stone_brick = stone_bricks;
    chimney_brick = bricks; plank = oak_planks; spruce = spruce_planks;
    timber = spruce_log(axis = y); beam = spruce_log(axis = x);
    stair = spruce_stairs; trim_stair = dark_oak_stairs; ridge = spruce_slab(type = bottom);
    porch_stair = cobblestone_stairs(facing = north, half = bottom);
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
    glass = glass_pane; sill = spruce_slab(type = top);
    shutter = oak_trapdoor(facing = south, half = bottom, open = true); porch_lamp = lantern(hanging = false);
  }
  floor ground {
    at = 0b; height = 4b;
    room bunker {
      from = (1b, 1b); size = (7b, 6b); kind = bunker; plinth = cobble; floor = plank; wall = plaster; frame = timber; ceiling = spruce;
      interior {
        dna { arch = rustic; mood = warm_hearth; }
        architecture { floor_pattern = plank; baseboard = trim; ceiling = beamed; }
        place bunk { asset = bed; group = groups.BedroomSuite; }
        place desk { asset = writing; group = groups.StudyNook; facing = west; }
        place room_lamp { asset = pendant; }
      }
    }
    facade bunker.south { door { at = center; size = (1b, 2b); block = door; hinge = left; frame = timber; lintel = beam; porch { depth = 1; floor = stone_brick; pillars = timber; lamps = porch_lamp; steps = porch_stair; } } }
    facade windows { on = [bunker.east, bunker.west, bunker.north]; window { at = center; size = (1b, 2b); y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; } }
  }
  roof { on = bunker; style = gable; axis = z; overhang = 1b; pitch = standard; stair = stair; trim = trim_stair; ridge = ridge; gable = plaster; under_eave = true; chimney { room = bunker; corner = nw; offset = (0b, 0b); width = 1b; rise = 2b; block = chimney_brick; cap = true; } }
  weathering { ground_moss { height = 2b; target = cobble; into = moss_cobble; rate = 30%; } corner_quoin { target = plaster; corners = stone_brick; } }
  anchor entry_door : std.entry { room = bunker; wall = south; normal = south; pool = "village:streets"; target = "road_join"; }
  anchor drop : br.LootSpawn { room = bunker; at = (2b, 1b, 2b); facing = south; tier = rare; table = "br:drop"; }
  target drop { minecraft = "minecraft:trapped_chest[facing=south]"; }
}
`;

const run = async (): Promise<void> => {
  await withTempDir('ashfox-hooks-', async (dir) => {
    const modelSource = HERON.replace(
      'model tideline_heron {',
      'model tideline_heron {\n  anchor beak_tip : std.station { bone = head; at = (0u, 2u, 4u); station_kind = "perch"; }',
    );
    writeFiles(dir, {
      'assets/module/br_rules.ashfox': `ashfox 1
module br_rules {
  export schema LootSpawn : anchor {
    field tier : enum(common, rare);
    field table : string;
  }
}`,
      'assets/models/tideline_heron.ashfox': modelSource,
      'assets/structures/outpost.ashfox': outpostStructSource,
    });
    writeWorkspace(dir, {
      name: 'hooks_probe',
      packages: [
        pkgSpec({
          name: 'module',
          root: 'assets/module',
          entries: [],
          modules: [{ subpath: './br_rules', path: 'br_rules.ashfox' }],
        }),
        pkgSpec({
          name: 'models',
          root: 'assets/models',
          entries: ['tideline_heron'],
        }),
        pkgSpec({
          name: 'structures',
          root: 'assets/structures',
          entries: ['outpost'],
        }),
      ],
      exports: [
        exportSpec('heron_glb', 'models', 'tideline_heron', 'glb', 'dist/heron'),
        exportSpec('outpost_glb', 'structures', 'outpost', 'glb', 'dist/outpost'),
        exportSpec('outpost_nbt', 'structures', 'outpost', 'java_structure', 'dist/nbt'),
      ],
    });

    const buildRes = await commandOutput(
      ['build', path.join(dir, '.ashfoxworkspace'), '--sdk', 'three', '--json'],
      { cwd: dir },
    );
    assert.equal(buildRes.status, 0, buildRes.stdout + buildRes.stderr);
    assert.equal(JSON.parse(buildRes.stdout).ok, true);

    const distFiles = fs.readdirSync(path.join(dir, 'dist'), {
      recursive: true,
      encoding: 'utf8',
    });
    const findDist = (sub: string, ext: string) => {
      const hit = distFiles.find((f) => f.includes(sub) && f.endsWith(ext));
      assert.ok(hit, `missing ${sub}*${ext} in ${distFiles.join(', ')}`);
      return path.join(dir, 'dist', hit);
    };

    // Model GLB carries anchor node + hooks extras matching prepareObservation.
    const heronGlb = parseGlbJson(fs.readFileSync(findDist('heron', '.glb')));
    assert.ok(heronGlb.nodes.some((n) => n.name === 'anchor_beak_tip'));
    assert.ok((heronGlb.extras?.ashfox?.hooks?.anchors.length ?? 0) >= 1);

    const observed = await prepareObservation(
      sealObservation({
        file: path.join(dir, 'assets/models/tideline_heron.ashfox'),
      }),
    );
    assert.ok(observed.document);
    const obsGlb = parseGlbJson(
      await compileModelGlbBytes(observed.document, extractModelGlbMeta(observed)),
    );
    assert.ok(obsGlb.nodes.some((n) => n.name === 'anchor_beak_tip'));

    // Structure GLB + Minecraft NBT preserve anchors & target block bindings.
    const structGlb = parseGlbJson(fs.readFileSync(findDist('outpost', '.glb')));
    assert.ok((structGlb.extras?.ashfox?.hooks?.anchors.length ?? 0) >= 2);
    const nbt = decodeStructureNbt(fs.readFileSync(findDist('nbt', '.nbt')));
    assert.ok(nbt.palette.some((p) => p.Name === 'minecraft:trapped_chest'));

    // Generated Three SDK emits hook types alongside build outputs.
    assert.ok(
      distFiles.some((f) => f.endsWith('.ts') || f.endsWith('.js')),
      distFiles.join(', '),
    );
  });
  console.log('CLI hooks GLB, NBT & SDK contracts ok');
};

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
