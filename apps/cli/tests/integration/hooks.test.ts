import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mock } from 'node:test';
import { checkSnapshot } from '@ashfox/asset-build';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';
import { inspect } from '../../src/observe/inspect';
import { extractModelGlbMeta } from '../../src/observe/operations';
import { compileModelGlbBytes, decodeStructureNbt, openAssetProject } from '@ashfox/engine-core';

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    opts?: { externalResourceFunction?: () => Promise<never> },
  ) => Promise<{ issues: { numErrors: number; numWarnings: number } }>;
};

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');

const runCli = (...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
  });

const writeFiles = (rootDir: string, files: Record<string, string>): void => {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
};

const parseGlbJson = (bytes: Uint8Array) => {
  assert.equal(Buffer.from(bytes).subarray(0, 4).toString('utf8'), 'glTF');
  const len = Buffer.from(bytes).readUInt32LE(12);
  return JSON.parse(Buffer.from(bytes.subarray(20, 20 + len)).toString('utf8')) as {
    nodes: { name?: string; children?: number[]; mesh?: number }[];
    extras?: { ashfox?: { hooks?: { anchors: unknown[]; cues: unknown[] } } };
  };
};

const actorModelSource = (): string => {
  const lantern = fs.readFileSync(
    path.join(REPO_ROOT, 'docs/showcase/assets/models/tideline_heron.ashfox'),
    'utf8',
  );
  return lantern
    .replace(
      'model tideline_heron {',
      'model sword_actor {\n  import "shared_modules/br_rules" as br;',
    )
    .replace(
      '\n}',
      `\n  anchor hilt_loot : br.LootSpawn { bone = root; at = (0u, 16u, 0u); tier = epic; table = "br:boss"; }\n  cue cleave : br.MeleeHitbox { clip = attack; at = 0.05s..0.25s; damage = 40; }\n}`,
    );
};

const medkitSpriteSource = (): string => `ashfox 1
sprite medkit {
  import "../module/shared.ashfox" as shared;
  import "../module/br_rules.ashfox" as br;
  profile = item;
  canvas = (128px, 128px);
  ellipse body {
    cx = 64px; cy = 72px; rx = 38px; ry = 34px;
    material = shared.red_skin;
    shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; }
    grain soft { amount = 1; seed = 23; }
  }
  part stem_top { mask = shared.stem; material = shared.bark_wood; at = (56px, 24px); shade { form = cylinder; light = top_left; contrast = 2; axis = [(4px, 0px), (12px, 20px)]; } }
  star shine { cx = 48px; cy = 54px; outer_r = 10px; inner_r = 3px; points = 4; material = shared.glint_gold; shade { form = flat; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
  anchor icon_loot : br.LootSpawn { at = (64px, 64px); tier = common; table = "br:meds"; }
}
`;

const sharedSpriteModuleSource = (): string => `ashfox 1
module shared {
  export material red_skin { ramp { mode = auto; base = #c94040; preset = organic; } }
  export material bark_wood { ramp { mode = auto; base = #734b34; preset = wood; } }
  export material glint_gold { ramp { mode = auto; base = #fff5e6; preset = warm; } }
  export mask stem {
    width = 16px; height = 20px;
    capsule body { from = (8px, 16px); to = (11px, 3px); radius = 3.2px; r2 = 2.5px; }
  }
}
`;

const outpostStructSource = (): string => `ashfox 1
structure outpost {
  import "std/structure/arrangement/groups" as groups;
  import "std/asset/furniture/single_bed" as bed;
  import "std/asset/furniture/nightstand" as bedside;
  import "std/asset/furniture/writing_desk" as writing;
  import "std/asset/furniture/oak_chair" as seat;
  import "std/asset/furniture/desk_lamp" as lamp;
  import "std/asset/furniture/pendant" as pendant;
  import "../module/br_rules.ashfox" as br;
  density = 2;
  seed = 77;
  size = (9b, 13b, 9b);
  palette {
    cobble = mix(cobblestone * 70%, mossy_cobblestone * 30%);
    moss_cobble = mossy_cobblestone;
    plaster = mix(white_terracotta * 85%, calcite * 15%);
    stone_brick = stone_bricks;
    chimney_brick = bricks;
    plank = oak_planks;
    spruce = spruce_planks;
    timber = spruce_log(axis = y);
    beam = spruce_log(axis = x);
    stair = spruce_stairs;
    trim_stair = dark_oak_stairs;
    ridge = spruce_slab(type = bottom);
    porch_stair = cobblestone_stairs(facing = north, half = bottom);
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
    glass = glass_pane;
    sill = spruce_slab(type = top);
    shutter = oak_trapdoor(facing = south, half = bottom, open = true);
    porch_lamp = lantern(hanging = false);
  }
  floor ground {
    y = 0b;
    height = 4b;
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
    facade bunker.south {
      door {
        at = center; width = 1b; height = 2b; block = door; hinge = left; frame = timber; lintel = beam;
        porch { depth = 1; floor = stone_brick; pillars = timber; lamps = porch_lamp; steps = porch_stair; }
      }
    }
    facade windows {
      on = [bunker.east, bunker.west, bunker.north];
      window { at = center; width = 1b; height = 2b; y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
  }
  roof {
    on = bunker; style = gable; axis = z; overhang = 1b; pitch = standard;
    stair = stair; trim = trim_stair; ridge = ridge; gable = plaster; under_eave = true;
    chimney { room = bunker; corner = nw; offset = (0b, 0b); width = 1b; rise = 2b; block = chimney_brick; cap = true; }
  }
  weathering {
    ground_moss { height = 2b; target = cobble; into = moss_cobble; rate = 30%; }
    corner_quoin { target = plaster; corners = stone_brick; }
  }
  anchor entry_door : std.entry { room = bunker; wall = south; normal = south; pool = "village:streets"; target = "road_join"; }
  anchor drop : br.LootSpawn { room = bunker; at = (2b, 1b, 2b); facing = south; tier = rare; table = "br:drop"; }
  target drop { minecraft = "minecraft:trapped_chest[facing=south]"; }
}
`;

const assertInvalidSoundHookRejected = (wsDir: string, temp: string): void => {
  const badDir = path.join(temp, 'bad_sound_hook');
  fs.cpSync(wsDir, badDir, { recursive: true });
  fs.rmSync(path.join(badDir, 'dist'), { recursive: true, force: true });
  fs.rmSync(path.join(badDir, '.ashfox'), { recursive: true, force: true });
  const badSound = path.join(badDir, 'assets/sounds/slash_sfx.ashfox');
  fs.writeFileSync(
    badSound,
    fs.readFileSync(badSound, 'utf8').replace('radius = 32;', 'radius = 999;'),
  );
  const badWs = path.join(badDir, '.ashfoxworkspace');
  const coldCheck = runCli('check', badWs, '--json');
  const warmCheck = runCli('check', badWs, '--json');
  const buildBad = runCli('build', badWs, '--json');
  assert.notEqual(coldCheck.status, 0);
  assert.equal(warmCheck.status, coldCheck.status);
  assert.equal(buildBad.status, coldCheck.status);
  const checkDiag = JSON.parse(coldCheck.stdout).diagnostics;
  const warmDiag = JSON.parse(warmCheck.stdout).diagnostics;
  const buildDiag = JSON.parse(buildBad.stdout).diagnostics;
  assert.ok(Array.isArray(checkDiag) && checkDiag.length > 0);
  assert.equal(checkDiag[0].file, 'assets/sounds/slash_sfx.ashfox');
  assert.match(checkDiag[0].message, /radius/);
  assert.deepEqual(warmDiag, checkDiag);
  assert.deepEqual(buildDiag, checkDiag);
};

const lowering: typeof import('../../../../packages/engine-core/src/compiler/program/asset/hir') = require('../../../../packages/engine-core/src/compiler/program/asset/hir');

const assertModelObservation = async (file: string) => {
  const snapshot = sealObservation({ file });
  const lower = mock.fn(lowering.buildAssetHir);
  const getter = mock.getter(lowering, 'buildAssetHir', () => lower);
  const observed = await prepareObservation(snapshot).finally(() => getter.mock.restore());
  assert.equal(lower.mock.callCount(), 1, 'cold model observation must lower exactly once');
  assert.ok(observed.document && observed.product?.kind === 'model');
  assert.equal(observed.document.scene, observed.product.model.scene);

  const compiled = checkSnapshot(snapshot);
  const product = compiled.products[0]!;
  assert.equal(product.kind, 'model');
  const opened = openAssetProject({
    workspace: product.workspace,
    entry: product.entry,
    identity: { id: 'observe', revision: compiled.buildKey, createdAt: '2000-01-01T00:00:00.000Z' },
  });
  assert.ok(opened.ok);
  const { project } = opened;
  const baseline = {
    ...observed,
    product,
    project,
    document: project.document,
    revision: compiled.sourceHash,
  };
  assert.equal(observed.project?.revision, compiled.buildKey);
  assert.deepEqual(observed.document, project.document);
  assert.deepEqual(await inspect(observed), await inspect(baseline));
  const meta = extractModelGlbMeta(observed);
  assert.ok(meta?.hooks?.anchors.length && meta.hooks.cues.length);
  assert.deepEqual(meta, extractModelGlbMeta(baseline));
  assert.deepEqual(
    await compileModelGlbBytes(observed.document, meta),
    await compileModelGlbBytes(project.document, extractModelGlbMeta(baseline)),
  );
};

const main = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-hooks-cli-'));
  try {
    const wsDir = path.join(temp, 'br_ws');
    writeFiles(wsDir, {
      '.ashfoxworkspace': JSON.stringify({
        format: 'ashfox-workspace',
        version: 1,
        name: 'br_ws',
        packages: [
          {
            name: 'shared_modules',
            root: 'assets/module',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: [],
              modules: [
                { subpath: './br_rules', path: 'br_rules.ashfox' },
                { subpath: './shared', path: 'shared.ashfox' },
              ],
              dependencies: [],
            },
          },
          {
            name: 'models',
            root: 'assets/models',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: [{ name: 'sword_actor', path: 'sword_actor.ashfox' }],
              modules: [],
              dependencies: [{ name: 'shared_modules' }],
            },
          },
          {
            name: 'structures',
            root: 'assets/structures',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: [{ name: 'outpost', path: 'outpost.ashfox' }],
              modules: [],
              dependencies: [],
            },
          },
          {
            name: 'sprites',
            root: 'assets/sprites',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: [{ name: 'medkit', path: 'medkit.ashfox' }],
              modules: [],
              dependencies: [],
            },
          },
          {
            name: 'sounds',
            root: 'assets/sounds',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: [{ name: 'slash_sfx', path: 'slash_sfx.ashfox' }],
              modules: [],
              dependencies: [],
            },
          },
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'dist/build' },
        exports: [
          {
            name: 'sword_glb',
            entry: { packageName: 'models', entryName: 'sword_actor' },
            format: 'glb',
            directory: 'dist/models',
          },
          {
            name: 'outpost_glb',
            entry: { packageName: 'structures', entryName: 'outpost' },
            format: 'glb',
            directory: 'dist/structures',
          },
          {
            name: 'outpost_nbt',
            entry: { packageName: 'structures', entryName: 'outpost' },
            format: 'java_structure',
            directory: 'dist/structures_nbt',
          },
          {
            name: 'medkit_png',
            entry: { packageName: 'sprites', entryName: 'medkit' },
            format: 'png',
            directory: 'dist/sprites',
          },
          {
            name: 'slash_wav',
            entry: { packageName: 'sounds', entryName: 'slash_sfx' },
            format: 'wav',
            directory: 'dist/sounds',
          },
        ],
      }),
      'assets/module/shared.ashfox': sharedSpriteModuleSource(),
      'assets/module/br_rules.ashfox': `ashfox 1
module br_rules {
  export schema LootSpawn : anchor {
    field tier : enum(common, rare, epic) = common;
    field table : string;
    target { minecraft = "minecraft:chest[facing=\${facing}]"; }
  }
  export schema MeleeHitbox : cue {
    field damage : number = 25;
  }
  export schema AiHearing : meta {
    field radius : float(0..120);
  }
}
`,
      'assets/models/sword_actor.ashfox': actorModelSource(),
      'assets/structures/outpost.ashfox': outpostStructSource(),
      'assets/sprites/medkit.ashfox': medkitSpriteSource(),
      'assets/sounds/slash_sfx.ashfox': `ashfox 1
sound slash_sfx {
  import "../module/br_rules.ashfox" as br;
  profile = impact;
  duration = 0.25s;
  seed = 42;
  space { preset = dry_close; mix = 4%; }
  voice thump : shockwave {
    pitch = 78hz;
    rise_ms = 0.25ms;
    duration_ms = 3.5ms;
    punch = 0.94;
    crack = 0.45;
    tail = 0.3;
    drive = 1.8;
    highpass = 45hz;
    gain { env = ad; attack = 0ms; peak = 1.0; curve = exp; }
  }
  voice hit : whoosh {
    velocity = lin(0: 0.8 -> 0.25: 2.0 -> 1: 0.25);
    thickness = 0.12;
    doppler = 0.5;
    sweep_pan = -0.4 -> 0.4;
    noise_tone = 0.65;
    filter : lowpass { cutoff = log(0: 6800hz -> 1: 900hz); q = 0.85; }
    exciter { amount = 0.25; freq = 3400hz; air = 0.45; }
    gain { env = ad; attack = 0ms; peak = 0.65; curve = exp; }
  }
  seq main {
    start = 0ms;
    step body { voice = thump; at = 0s; duration = 200ms; vary_pitch = -40cents..40cents; }
    step swing { voice = hit; at = 0s; duration = 180ms; vary_gain = 92%..108%; }
  }
  variants { base = 42; alternate = 43; }
  master { target = -12lufs; peak = -1.5db; limit = true; }
  meta radius_meta : br.AiHearing { target = slash_sfx; radius = 32; }
}
`,
    });

    const wsPath = path.join(wsDir, '.ashfoxworkspace');
    await assertModelObservation(path.join(wsDir, 'assets/models/sword_actor.ashfox'));
    const buildRes = runCli('build', wsPath, '--sdk', 'three,unity,godot', '--json');
    assert.equal(buildRes.status, 0, buildRes.stdout + buildRes.stderr);
    const built = JSON.parse(buildRes.stdout).result;

    // 1. Verify unified SDK directory includes typed hook schemas for TS, C#, and GDScript.
    const sdkDir = path.join(wsDir, 'dist/build/sdk');
    const tsText = fs.readFileSync(path.join(sdkDir, 'ashfox-three.ts'), 'utf8');
    const csText = fs.readFileSync(path.join(sdkDir, 'AshfoxRuntime.cs'), 'utf8');
    const gdText = fs.readFileSync(path.join(sdkDir, 'ashfox_runtime.gd'), 'utf8');
    assert.match(tsText, /BrRulesLootSpawn/);
    assert.match(tsText, /export function getHooks/);
    assert.match(csText, /namespace Ashfox\.Hooks/);
    assert.match(gdText, /class AshfoxHooks:/);

    const exportDir = (expId: string): string => {
      const match = (built.exports as { id: string; directory: string }[]).find(
        (e) => e.id === expId,
      );
      assert.ok(match, `Missing export ${expId}`);
      return match.directory;
    };

    // 2. Verify <target>.hooks.json across model, structure, sprite, sound exports.
    for (const expId of [
      'sword_glb',
      'outpost_glb',
      'outpost_nbt',
      'medkit_png',
      'slash_wav',
    ] as const) {
      const hooksPath = path.join(exportDir(expId), `${expId}.hooks.json`);
      assert.ok(fs.existsSync(hooksPath), `Missing ${hooksPath}`);
      const hooksJson = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      assert.equal(hooksJson.schemaVersion, 1);
    }

    // 3. Verify glTF extras.ashfox.hooks, bone-parented Empty Node, and gltf-validator.
    const swordGlb = fs.readFileSync(path.join(exportDir('sword_glb'), 'sword_glb.glb'));
    const swordGltf = parseGlbJson(swordGlb);
    assert.equal(swordGltf.extras?.ashfox?.hooks?.anchors.length, 1);
    const anchorIdx = swordGltf.nodes.findIndex((n) => n.name === 'anchor_hilt_loot');
    assert.ok(anchorIdx >= 0);
    assert.equal(swordGltf.nodes[anchorIdx]?.mesh, undefined);
    const rootBoneNode = swordGltf.nodes.find((n) => n.name === 'root');
    assert.ok(rootBoneNode?.children?.includes(anchorIdx));

    const glbReport = await validator.validateBytes(swordGlb, {
      externalResourceFunction: async () => {
        throw new Error('GLB must be self-contained');
      },
    });
    assert.equal(glbReport.issues.numErrors, 0);

    // 4. Verify NBT target override and bundle verification with .hooks.json present.
    const nbt = decodeStructureNbt(
      fs.readFileSync(path.join(exportDir('outpost_nbt'), 'outpost_nbt.nbt')),
    );
    assert.ok(nbt.palette.some((e) => e.Name === 'minecraft:trapped_chest'));
    assert.ok(built.exports.length >= 5);

    const checkBundle = runCli('check', path.join(wsDir, 'dist/build'));
    assert.equal(checkBundle.status, 0, checkBundle.stdout + checkBundle.stderr);

    // 5. Verify CLI rejects inline schema in ashfox 1 entry file.
    const badDir = path.join(temp, 'bad_inline');
    fs.cpSync(wsDir, badDir, { recursive: true });
    const badSprite = path.join(badDir, 'assets/sprites/medkit.ashfox');
    fs.writeFileSync(
      badSprite,
      fs
        .readFileSync(badSprite, 'utf8')
        .replace(
          'anchor icon_loot',
          'schema InlineTag : anchor { field tag : string; }\n  anchor icon_loot',
        ),
    );
    const badCheck = runCli('check', '--no-cache', path.join(badDir, '.ashfoxworkspace'), '--json');
    assert.notEqual(badCheck.status, 0);
    assert.match(badCheck.stdout + badCheck.stderr, /hooks\.inline-schema-forbidden/);

    // 6. Verify sound entries with invalid hook schema values fail identically in check and build.
    assertInvalidSoundHookRejected(wsDir, temp);

    console.log('ashfox hooks CLI integration tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
