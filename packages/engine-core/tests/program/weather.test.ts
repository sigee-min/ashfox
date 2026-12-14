import { compileFurnishedRoom } from '../support/camera';
import { readPaletteState as asState, stateKey as keyOf } from '../../src/project/structure/block';
import { literal as toLiteral } from '../support/blocks';
import { cell, literal } from '../support/blocks';

import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { testStructureCatalog } from '../support/look';
import { buildCustomPlacementsFromTags } from '../../src/compiler/structure/ops/hygiene';
import { resolveStructureUnitDesigns } from '../../src/compiler/structure/designResolve';
import { runWeatherAndSocketOp } from '../../src/compiler/structure/ops/frameOps';
import { visitRoomCorners } from '../../src/compiler/structure/ops/corners';
import { isFootprintCorner, visitRoomPerimeter } from '../../src/compiler/structure/ops/octagon';
import type { IntVec3, WeatheringRule } from '../../src/project/structure/contract';
import {
  applyWeatheringRules,
  createEvalState,
  IDENTITY_FRAME,
} from '../../src/compiler/structure/weather/weathering';
import {
  seededNoise,
  type WeatheringContext,
} from '../../src/compiler/structure/weather/weatherCtx';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileDirectoryWorkspace,
  compileStructureUnits,
  parseStructureSource,
  virtualLibrarySpecifierFromPath,
  type StructureSourceUnit,
} from '../../src/index';
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const loadStdLibs = (): Map<string, string> => {
  const stdDir = path.join(REPO_ROOT, 'packages/library/std');
  const out = new Map<string, string>();
  for (const rel of fs.readdirSync(stdDir, { recursive: true }) as string[]) {
    if (!rel.endsWith('.ashfox')) continue;
    const spec = virtualLibrarySpecifierFromPath(`library/std/${rel.replaceAll(path.sep, '/')}`);
    if (spec) out.set(spec, fs.readFileSync(path.join(stdDir, rel), 'utf8'));
  }
  return out;
};
const STD_LIBS = loadStdLibs();
const relPosix = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));
const compileInline = (source: string) => {
  if (source.includes('asset = hanging;'))
    return compileFurnishedRoom(parseStructureSource(source, 'w.ashfox').id, source);
  const units = new Map<string, StructureSourceUnit>([
    ['w.ashfox', parseStructureSource(source, 'w.ashfox')],
  ]);
  return compileStructureUnits(testStructureCatalog, 'w.ashfox', units, {}, relPosix);
};
const testRustStreakDeterministic = (): void => {
  const src = `ashfox 1
structure rust_facility { import "std/asset/furniture/pendant" as hanging;
  density = 2; seed = 42; size = (9b, 7b, 9b);
  palette {
    metal = "minecraft:iron_block";
    rust = "minecraft:exposed_copper";
    floor = "minecraft:black_concrete";
    door = "minecraft:iron_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 5b;
    room bay {
      from = (1b, 1b); size = (7b, 7b); kind = lab; plinth = floor; floor = floor; wall = metal; ceiling = metal;
      interior { dna { arch = rustic; } place room_lamp { asset = hanging; } }
    }
    facade bay.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
  weathering {
    rust_streak { target = metal; into = rust; rate = 85%; length = 4b; }
  }
}`;
  const a = compileInline(src);
  const b = compileInline(src);
  assert.deepEqual(
    exportStructureNbt(a),
    exportStructureNbt(b),
    'rust_streak must be deterministic',
  );
  assert.ok(a.grid.states.map(literal).includes('minecraft:exposed_copper'));
  assert.equal(
    a.audit.hardGates.filter((g) => !g.passed).length,
    0,
    JSON.stringify(a.audit.hardGates.filter((g) => !g.passed)),
  );
};
const testWallBreachPreservesGates = (): void => {
  const src = `ashfox 1
structure ruined_post { import "std/asset/furniture/pendant" as hanging;
  density = 2; seed = 77; size = (11b, 7b, 11b);
  palette {
    wall = "minecraft:stone_bricks";
    floor = "minecraft:cobblestone";
    rubble = "minecraft:cobblestone_slab[type=bottom]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall {
      from = (1b, 1b); size = (9b, 9b); kind = outpost; plinth = floor; floor = floor; wall = wall; ceiling = wall;
      interior { dna { arch = rustic; } place room_lamp { asset = hanging; } }
    }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
  weathering {
    wall_breach { target = wall; rubble = rubble; rate = 90%; max_width = 2b; height = 2b; }
  }
}`;
  const built = compileInline(src);
  const failed = built.audit.hardGates.filter((g) => !g.passed);
  assert.equal(failed.length, 0, `Hard gates failed after wall_breach: ${JSON.stringify(failed)}`);
  assert.ok(
    built.grid.states
      .map(literal)
      .some((s) => s.includes('cobblestone_slab') || s.includes('cobblestone')),
  );
  const fullWall = built.grid.voxels.filter((v) => v === 0).length;
  assert.ok(fullWall > 0);
};
const testShatteredGlassAndVineOvergrowth = (): void => {
  const src = `ashfox 1
structure overgrown_store { import "std/asset/furniture/pendant" as hanging;
  density = 2; seed = 109; size = (11b, 7b, 11b);
  palette {
    wall = "minecraft:bricks";
    floor = "minecraft:smooth_stone";
    glass = "minecraft:glass_pane";
    shard = "minecraft:light_gray_stained_glass_pane";
    vines = "minecraft:oak_leaves[persistent=true]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 5b;
    room shop {
      from = (1b, 1b); size = (9b, 9b); kind = shop; plinth = floor; floor = floor; wall = wall; ceiling = wall;
      interior { dna { arch = rustic; } place room_lamp { asset = hanging; } }
    }
    facade shop.south { door { at = center; width = 1b; height = 2b; block = door; } }
    facade side_win {
      on = [shop.east, shop.west, shop.north];
      window { at = center; width = 3b; height = 2b; y_offset = 1b; glass = glass; }
    }
  }
  weathering {
    shattered_glass { target = glass; shard = shard; rate = 65%; }
    vine_overgrowth { target = wall; into = vines; rate = 80%; height = 4b; }
  }
}`;
  const built = compileInline(src);
  const failed = built.audit.hardGates.filter((g) => !g.passed);
  assert.equal(failed.length, 0, `Hard gates failed: ${JSON.stringify(failed)}`);
  assert.ok(built.grid.states.map(literal).some((s) => s.includes('oak_leaves')));
  assert.ok(
    built.grid.states.map(literal).some((s) => s.includes('light_gray_stained_glass_pane')),
  );
};
const testDungeonAndGenreStdKitsHooks = (): void => {
  assert.ok(STD_LIBS.has('std/structure/dungeon/corridor'));
  assert.ok(STD_LIBS.has('std/structure/dungeon/chamber'));
  assert.ok(STD_LIBS.has('std/structure/dungeon/trap_gate'));
  assert.ok(STD_LIBS.has('std/structure/arch/medieval'));
  assert.ok(!STD_LIBS.has('std/structure/furnish/lighting'));
  assert.ok(!STD_LIBS.has('std/structure/furnish/storage'));
  const medievalSrc = `ashfox 1
structure citadel_gate { import "std/asset/furniture/lighting" as lights; import "std/asset/furniture/cabinet" as storage;
  import "std/structure/arch/medieval" as arch;
  import "std/core/hook/world" as world_hook;
  density = 2; seed = 55; size = (11b, 7b, 11b);
  palette {
    floor = "minecraft:cobblestone";
    wall = "minecraft:stone_bricks";
    beam = "minecraft:oak_log[axis=y]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall {
      from = (1b, 1b); size = (9b, 9b); kind = tavern; plinth = floor; floor = floor; wall = wall; frame = beam; ceiling = wall;
      interior {
        dna { arch = rustic; mood = warm_hearth; }
        architecture { floor_pattern = plank; baseboard = trim; wainscot = paneled; ceiling = beamed; }
        place cupboard {asset=storage; against=wall; facing=south;}
        place room_lamp { asset = lights.Chandelier; }
      }
    }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
  place arch.StoneArchway { at = (0b, 0b, 0b); rotate = 0; }
  anchor gate_portal : world_hook.PortalGate { room = hall; at = (4b, 1b, 8b); facing = south; target_world = "overworld"; destination = "courtyard"; }
}`;
  const res = compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'genre_kit_verify',
      packages: [
        {
          name: 'app',
          root: 'assets',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'citadel_gate', path: 'structures/citadel_gate.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    }),
    [{ path: 'assets/structures/citadel_gate.ashfox', source: medievalSrc }],
    STD_LIBS,
  );
  assert.equal(res.ok, true, res.ok ? '' : res.diagnostics.map((d) => d.message).join('\n'));
  const prod = res.products[0]!;
  assert.equal(prod.kind, 'structure');
  const built = prod.structure;
  assert.equal(built.audit.hardGates.filter((g) => !g.passed).length, 0);
  assert.ok(built.hooks?.anchors.some((a) => a.id === 'gate_portal'));
};
testRustStreakDeterministic();
testWallBreachPreservesGates();
testShatteredGlassAndVineOvergrowth();
testDungeonAndGenreStdKitsHooks();
const testGrid = (blocks: string[], tags: (string | null)[], width = blocks.length) => {
  const states = ['minecraft:air', ...blocks];
  const typed = states.map(asState);
  const voxels = Int32Array.from(blocks, (block) => states.indexOf(block));
  const ctx: WeatheringContext = {
    blocks: testStructureCatalog.blocks,
    size: [width, blocks.length / width, 1],
    voxels,
    states: typed,
    customTags: tags,
    rooms: new Map(),
    chimneyTops: [],
    groundY: 0,
    ownerPath: 'weather.ashfox',
    seed: 1,
    resolve: (state) => ({ state: asState(state), assetAlias: null }),
    isEmptyWrite: (state) => state.block === 'air',
    put: (x, y, z, value, alias) => {
      const state = toLiteral(value);
      const i = (y * ctx.size[2] + z) * ctx.size[0] + x;
      if (!states.includes(state)) {
        states.push(state);
        typed.push(value);
      }
      voxels[i] = states.indexOf(state);
      tags[i] = alias;
    },
  };
  return ctx;
};
{
  const target = 'minecraft:oak_planks',
    into = 'minecraft:moss_block';
  const ctx = testGrid([target, 'minecraft:stone', target], [null, null, 'unseen']);
  applyWeatheringRules(ctx, [{ kind: 'ground_moss', target, into, height: 0, rate: 1 }]);
  assert.deepEqual(
    Array.from(ctx.voxels, (i) => toLiteral(ctx.states[i]!)),
    [into, 'minecraft:stone', target],
  );
  assert.equal(ctx.customTags?.[2], 'unseen');
}
for (const [target, into, expected] of [
  ['oak_stairs[facing=east]', 'exposed_copper', 'exposed_copper'],
  ['oak_stairs[facing=east]', 'air', 'air'],
  ['anvil[facing=east]', 'chipped_anvil', 'chipped_anvil[facing=east]'],
  ['anvil[facing=east]', 'chipped_anvil[facing=west]', 'chipped_anvil[facing=west]'],
  ['lantern[hanging=true]', 'soul_lantern', 'soul_lantern[hanging=true]'],
  ['red_bed[facing=east,part=head]', 'blue_bed', 'blue_bed[facing=east,part=head]'],
  ['furnace[facing=east,lit=true]', 'blast_furnace', 'blast_furnace[facing=east,lit=true]'],
  ['oak_slab[type=top]', 'cauldron', 'cauldron'],
  ['oak_sign[rotation=4]', 'red_banner', 'red_banner[rotation=4]'],
  ['oak_sign[rotation=4,waterlogged=true]', 'red_banner', 'red_banner[rotation=4]'],
  ['red_banner[rotation=4]', 'oak_sign[rotation=8]', 'oak_sign[rotation=8]'],
  [
    'oak_stairs[facing=east,half=top]',
    'spruce_stairs[half=bottom]',
    'spruce_stairs[facing=east,half=bottom]',
  ],
  ['chain[axis=x]', 'end_rod', 'end_rod'],
  ['end_rod[facing=up]', 'chain', 'chain'],
  ['wall_torch[facing=east]', 'torch', 'torch'],
  ['oak_log[axis=x]', 'stone', 'stone'],
  ['oak_log[axis=x]', 'birch_log', 'birch_log[axis=x]'],
  [
    'glass_pane[east=true,north=true]',
    'cyan_stained_glass_pane[east=false]',
    'cyan_stained_glass_pane[east=false,north=true]',
  ],
] as const) {
  const ctx = testGrid(['minecraft:stone', 'minecraft:' + target], [null, null], 1);
  applyWeatheringRules(ctx, [
    {
      kind: 'rust_streak',
      target: 'minecraft:' + target,
      into: 'minecraft:' + into,
      rate: 1,
      length: 1,
    },
  ]);
  assert.equal(toLiteral(ctx.states[ctx.voxels[1]!]!), 'minecraft:' + expected);
  if (expected === 'air') assert.equal(ctx.voxels[1], 0);
}
for (const depth of [0, 2]) {
  const { grid } = compileInline(`ashfox 1
structure below {
size=(3b,4b,3b); origin_y = ${-depth}b;
palette {base="minecraft:stone"; moss="minecraft:cobblestone";}
box {from=(0b,${-depth}b,0b);to=(2b,0b,2b);block=base;}
weathering {ground_moss {target=base; into=moss; height=0b; rate=100%;}}
}`);
  assert.equal(literal(grid.states[grid.voxels[depth * 9]!]!), 'minecraft:cobblestone');
  if (depth) {
    assert.equal(literal(grid.states[grid.voxels[0]!]!), 'minecraft:stone');
  }
}
{
  const base = testGrid(Array(64).fill('minecraft:stone'), Array(64).fill(null), 4);
  const ctx: WeatheringContext = {
    ...base,
    size: [4, 4, 4],
    chimneyTops: [[2, 2, 2]],
    voxels: new Proxy(base.voxels, {
      get() {
        throw Error('unexpected read');
      },
    }),
    resolve: (key) => {
      if (key === 'missing') throw Error('unknown key');
      return { state: asState(key), assetAlias: null };
    },
    put: () => assert.fail('unexpected write'),
  };
  for (const rule of [
    { kind: 'ground_moss', target: 'stone', into: 'moss', height: 1, rate: 0 },
    { kind: 'chimney_soot', radius: 1, rate: 0 },
    { kind: 'wall_breach', height: 2, maxWidth: 2, rate: 0, rubble: 'stone' },
    { kind: 'vine_overgrowth', height: 2, rate: 0, into: 'leaves' },
    { kind: 'rust_streak', length: 2, rate: 0, into: 'rust' },
    { kind: 'shattered_glass', rate: 0, shard: 'glass' },
  ] as const) {
    applyWeatheringRules(ctx, [rule]);
    if (rule.kind === 'chimney_soot') continue;
    const key = 'into' in rule ? 'into' : 'rubble' in rule ? 'rubble' : 'shard';
    assert.throws(() => applyWeatheringRules(ctx, [{ ...rule, [key]: 'missing' }]), /unknown key/);
  }
}
{
  const target = 'minecraft:stone_bricks',
    into = 'minecraft:deepslate_bricks';
  for (const rule of [
    { kind: 'ground_moss', target, into, height: 0, rate: 1 },
    { kind: 'corner_quoin', target, corners: into },
    { kind: 'chimney_soot', radius: 1, rate: 1 },
  ] as const) {
    const tags = ['unseen', null];
    const ctx = testGrid([target, target], tags);
    applyWeatheringRules(
      {
        ...ctx,
        rooms: new Map([
          [
            'test',
            {
              name: 'test',
              kind: 'hall',
              acousticSpace: 'stone_hall',
              enclosed: true,
              from: [0, 0, 0],
              to: [1, 0, 0],
            },
          ],
        ]),
        chimneyTops: [[0, 0, 0]],
      },
      [rule],
    );
    assert.equal(toLiteral(ctx.states[ctx.voxels[1]!]!), into);
    assert.deepEqual(
      buildCustomPlacementsFromTags(
        ctx.size,
        ctx.voxels,
        ctx.states.map((s) => cell(keyOf(s))),
        tags,
        () => 'north',
      ),
      [
        {
          x: 0,
          y: 0,
          z: 0,
          facing: 'north',
          assetAlias: 'unseen',
          fallbackState: target.replace('minecraft:', ''),
        },
      ],
    );
  }
}
const octagon = (x: number, width: number, depth: number) =>
  ({
    name: 'oct' + x,
    kind: 'hall',
    acousticSpace: 'stone_hall',
    enclosed: true,
    shape: 'octagon',
    from: [x, 0, 0],
    to: [x + width - 1, 2, depth - 1],
  }) as const;
for (let width = 3; width <= 96; width++) {
  for (let depth = 3; depth <= 96; depth++) {
    const room = octagon(7, width, depth);
    const expected: number[] = [];
    visitRoomPerimeter(room, (x, z) => {
      if (isFootprintCorner(x, z, room.from, room.to, room.shape)) expected.push(x, z);
    });
    let reads = 0;
    const count = (point: IntVec3) =>
      new Proxy(point, {
        get(target, key) {
          reads++;
          return Reflect.get(target, key);
        },
      });
    const actual: number[] = [];
    visitRoomCorners({ ...room, from: count(room.from), to: count(room.to) }, (x, z) =>
      actual.push(x, z),
    );
    assert.deepEqual(actual, expected, width + 'x' + depth);
    assert.ok(reads <= 24 && actual.length <= 24, 'bounded corner work');
  }
}
{
  const file = 'weather.ashfox';
  const unit = parseStructureSource(
    `ashfox 1
structure quoin {
  size=(6b,3b,96b); seed=37;
  palette { stone="minecraft:stone"; trim=mix("minecraft:bricks","minecraft:glass"); }
  set { at=(0b,0b,0b); block=stone; }
}`,
    file,
  );
  const { units } = resolveStructureUnitDesigns(new Map([[file, unit]]), relPosix);
  const state = createEvalState(testStructureCatalog, file, units, relPosix);
  state.states.push(cell('stone'));
  state.stateToIdx.set('minecraft:stone', 1);
  state.voxels.fill(1);
  const dispatch = (...rules: WeatheringRule[]) =>
    runWeatherAndSocketOp(state, file, { op: 'weathering', rules }, IDENTITY_FRAME, () =>
      assert.fail('unexpected vector'),
    );
  const moss = { kind: 'ground_moss', target: 'stone', into: 'trim', rate: 0, height: 1 } as const;
  const quoin = { kind: 'corner_quoin', target: 'stone', corners: 'trim' } as const;
  const values = state.rooms.values.bind(state.rooms);
  let reads = 0;
  Object.defineProperty(state.rooms, 'values', {
    value: () => {
      reads++;
      return values();
    },
  });
  const expected = Array<string>(state.voxels.length).fill('minecraft:stone');
  for (const offset of [0, 3]) {
    const room = octagon(offset, 3, 96);
    state.registerRoom(room);
    reads = 0;
    for (let i = 0; i < 64; i++) {
      dispatch();
      dispatch(moss);
    }
    assert.throws(() => dispatch({ ...moss, into: 'missing' }), /Unknown palette key/);
    assert.throws(() => dispatch({ ...moss, target: 'missing' }), /Unknown palette key/);
    assert.equal(reads, 0);
    dispatch(quoin, quoin);
    visitRoomPerimeter(room, (x, z) => {
      if (!isFootprintCorner(x, z, room.from, room.to, room.shape)) return;
      for (const y of [0, 2]) {
        expected[(y * 96 + z) * 6 + x] =
          seededNoise(37, x, y, z) <= 0.5 ? 'minecraft:bricks' : 'minecraft:glass';
      }
    });
    assert.deepEqual(
      Array.from(state.voxels, (v) => literal(state.states[v]!)),
      expected,
    );
  }
}
console.log('ashfox genre weathering & structure kit tests ok');
