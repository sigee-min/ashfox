import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileStructureUnits,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';
import { StructureInputError } from '../../src/project/structure/contract';
import {
  describeBlockState,
  isKnownBlockState,
  knownBlockNames,
} from '../../src/compiler/structure/tiles/blocks';
import {
  isKnownTile,
  knownTileIds,
  tileMeanSrgb,
  tileSemantics,
} from '../../src/compiler/structure/tiles/tileSemantics';
import { solidBlockForStair } from '../../src/compiler/structure/tiles/stairSolid';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import type {
  InteriorRoomInput,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { computeInteriorRadiosity } from '../../src/compiler/structure/interior/radiosity';
import { buildPlayableStructureMeta } from '../../src/compiler/structure/meta/playableMeta';
import { PAINTED_TILE_IDS } from '../../src/compiler/structure/tiles/tiles';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const collectAshfox = (dir: string, out: string[] = []): string[] => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'dist' || e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) collectAshfox(full, out);
    else if (e.name.endsWith('.ashfox')) out.push(full);
  }
  return out;
};

const compileOne = (src: string, file = 'blocksem.ashfox') => {
  const units = new Map<string, StructureSourceUnit>([[file, parseStructureSource(src, file)]]);
  return compileStructureUnits(file, units, {}, (_o, s) => s);
};

const structureWith = (palette: string): string => `ashfox 1
structure probe {
  size = (5b, 4b, 5b);
  palette {
${palette}
  }
  floor f0 {
    y = 0b; height = 3b;
    room hall { from = (0b, 0b); size = (5b, 5b); kind = living; plinth = wall; floor = wall; wall = wall; ceiling = wall; }
  }
}`;

// Every minecraft: block the std library and showcase author must resolve directly.
{
  const files = [
    ...collectAshfox(path.join(REPO_ROOT, 'library/std')),
    ...collectAshfox(path.join(REPO_ROOT, 'showcase')),
  ];
  assert.ok(files.length > 100, `expected std+showcase sources, got ${files.length}`);
  const missing = new Set<string>();
  for (const file of files) {
    for (const m of fs
      .readFileSync(file, 'utf8')
      .matchAll(/"(minecraft:[a-z0-9_]+(\[[^\]"]*\])?)"/g)) {
      if (!isKnownBlockState(m[1]!)) missing.add(`${m[1]} (${path.relative(REPO_ROOT, file)})`);
    }
  }
  assert.deepEqual([...missing], [], 'std/showcase blocks missing from the catalog');
}

// The tile catalog is closed both ways: painted <=> has semantics.
{
  assert.deepEqual([...knownTileIds()].sort(), [...PAINTED_TILE_IDS].sort());
  for (const id of knownTileIds()) {
    const sem = tileSemantics(id);
    if (/metal|steel/.test(sem.pbr)) assert.equal(sem.material, 'metal', id);
  }
  assert.equal(isKnownTile('water'), false);
}

// Every block descriptor references known tiles and derives `light` from `emissive`.
for (const name of knownBlockNames()) {
  const d = describeBlockState(name);
  for (const face of [d.top, d.side, d.bottom, d.front])
    assert.ok(isKnownTile(face), `${name}: ${face}`);
  assert.equal(d.light, d.emissive !== null, name);
}
// Every catalog stair names a catalog full block as its roof backing.
for (const name of knownBlockNames()) {
  if (describeBlockState(name).shape !== 'stair') continue;
  const solid = solidBlockForStair(name);
  assert.ok(solid && describeBlockState(solid).shape === 'full', `${name} -> ${solid}`);
}
assert.throws(() => describeBlockState('minecraft:bedrock'), /not in the structure block catalog/);

// Std/showcase blocks the old substring fallback mis-resolved now carry their own semantics.
{
  assert.equal(describeBlockState('minecraft:lectern').interact, 'workstation');
  assert.equal(describeBlockState('minecraft:brewing_stand').shape, 'pot');
  const blast = describeBlockState('minecraft:blast_furnace[lit=true]');
  assert.equal(blast.emissive, 'furnace');
  assert.equal(blast.front, 'furnace_lit');
  assert.equal(describeBlockState('minecraft:cherry_stairs').side, 'cherry_planks');
  assert.equal(describeBlockState('minecraft:red_terracotta').side, 'red_terracotta');
  assert.equal(describeBlockState('minecraft:gold_block').material, 'metal');
  assert.equal(describeBlockState('minecraft:soul_lantern').emissive, 'soul');
  assert.equal(describeBlockState('minecraft:oak_sign').passable, true);
}

// Bounce albedo comes from the painted tile: grey masonry stays grey, leaves are green.
{
  for (const id of ['stone_bricks', 'deepslate_bricks', 'stone']) {
    const [r, g, b] = tileMeanSrgb(id, 1)!;
    assert.ok(Math.abs(r - b) < 0.06 && Math.abs(r - g) < 0.06, `${id} albedo ${[r, g, b]}`);
  }
  const [lr, lg, lb] = tileMeanSrgb('leaves', 1)!;
  assert.ok(lg > lr && lg > lb, 'leaves albedo must be green');
}

// Radiosity bounce from grey masonry stays as neutral as a grey-tinted control room.
{
  const room: InteriorRoomInput = {
    room_id: 'cell',
    kind: 'living',
    style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
    architecture: {
      floor_pattern: 'plank',
      baseboard: 'stone_plinth',
      wainscot: 'paneled',
      molding: 'timber_cornice',
      ceiling: 'flat',
    },
    bounds_from: [0, 0, 0],
    bounds_to: [6, 4, 6],
    openings: [{ id: 'w', kind: 'window', wall: 'north', from: [2, 2, 0], to: [3, 3, 0] }],
    volumes: [],
    props: [],
    stories: [],
    draperies: [],
    seed: 1,
  } as unknown as InteriorRoomInput;
  const shell = (tile: string, tint?: string): SubVoxelBoxIR[] =>
    (
      [
        ['floor', [0, 0, 0], [112, 16, 112]],
        ['ceil', [0, 64, 0], [112, 80, 112]],
        ['wn', [0, 16, 0], [112, 64, 16]],
        ['ws', [0, 16, 96], [112, 64, 112]],
        ['ww', [0, 16, 0], [16, 64, 112]],
        ['we', [96, 16, 0], [112, 64, 112]],
      ] as const
    ).map(([id, from_16, to_16]) => ({
      id,
      from_16,
      to_16,
      tile_id: tile,
      layer: 'opaque' as const,
      ...(tint ? { color_tint: tint } : {}),
    }));
  const warmth = (tile: string, tint?: string): number => {
    const ir = {
      room_id: 'cell',
      units_per_block: 16 as const,
      boxes: shell(tile, tint),
      clear_path_cells: [],
      corbel_blocked_cells: [],
    };
    const f = computeInteriorRadiosity(room, ir, { bounces: 2 }, [0.2, -0.75, 0.63]);
    let [rb, all] = [0, 0];
    for (let i = 0; i < f.bounce_r.length; i += 1) {
      rb += f.bounce_r[i]! - f.bounce_b[i]!;
      all += f.bounce_r[i]! + f.bounce_g[i]! + f.bounce_b[i]!;
    }
    return all > 0 ? rb / all : 0;
  };
  const control = warmth('stone', '#808080');
  const red = warmth('stone', '#a04030');
  // Red clay bricks are the sensitivity check: they must read clearly warmer than grey.
  assert.ok(Math.abs(warmth('bricks') - control) > (red - control) / 4, 'bricks must bleed warm');
  for (const id of ['stone_bricks', 'deepslate_bricks']) {
    const w = warmth(id);
    assert.ok(
      Math.abs(w - control) < (red - control) / 4,
      `${id} bounce warmth ${w} vs ${control}`,
    );
  }
}

// Colliders and interactables read the descriptor, not the block name.
{
  const grid = {
    id: 'semantics',
    dataVersion: 3955,
    density: 1,
    seed: 1,
    size: [3, 1, 1],
    states: [
      'minecraft:air',
      'minecraft:red_banner',
      'minecraft:brewing_stand',
      'minecraft:iron_block',
    ],
    voxels: new Int32Array([1, 2, 3]),
    customTags: [null, null, null],
    customPlacements: [],
    floors: [],
    rooms: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 0,
      facadeCount: 0,
      stairCount: 0,
      furnishCount: 0,
      weatheringCount: 0,
      rawSetCount: 3,
    },
  } as unknown as StructureGrid;
  const meta = buildPlayableStructureMeta(grid, []);
  assert.deepEqual(
    meta.colliders.map((c) => c.material),
    ['metal'],
    'banner and brewing stand are passable; only the iron block collides',
  );
  assert.deepEqual(
    meta.interactables.map((i) => i.kind),
    ['workstation'],
  );
}

// Unknown authored blocks are compile diagnostics, never guessed substitutes.
{
  const expectUnknown = (palette: string, name: string): void => {
    assert.throws(
      () => compileOne(structureWith(palette)),
      (err: unknown) =>
        err instanceof StructureInputError &&
        err.detail.code === 'structure.unknown-block' &&
        String(err.detail.actual).includes(name),
    );
  };
  expectUnknown('    wall = "minecraft:bedrock";', 'minecraft:bedrock');
  expectUnknown(
    '    wall = mix("minecraft:stone" * 90%, "minecraft:stone_brikcs" * 10%);',
    'Did you mean "minecraft:stone_bricks"',
  );
  const ok = compileOne(structureWith('    wall = "minecraft:tuff";'));
  assert.ok(ok.grid.states.includes('minecraft:tuff'));
}

// An asset palette entry's vanilla fallback is checked where it is authored.
{
  const mod = `ashfox 1
module m1 {
  palette { p = asset(prop, "minecraft:bogus"); }
  export prefab A { set { at = (0b, 0b, 0b); block = p; } }
}`;
  const root = `ashfox 1
structure s {
  import "./m1.ashfox" as a;
  size = (3b, 3b, 3b);
  palette { stone = "minecraft:stone_bricks"; }
  box { from = (0b, 0b, 0b); to = (2b, 0b, 2b); block = stone; }
  place a.A { at = (1b, 1b, 1b); rotate = 0; }
}`;
  const units = new Map<string, StructureSourceUnit>([
    ['m1.ashfox', parseStructureSource(mod, 'm1.ashfox')],
    ['s.ashfox', parseStructureSource(root, 's.ashfox')],
  ]);
  assert.throws(
    () =>
      compileStructureUnits('s.ashfox', units, {}, (o, spec) =>
        path.posix.normalize(path.posix.join(path.posix.dirname(o), spec)),
      ),
    (err: unknown) =>
      err instanceof StructureInputError &&
      err.detail.code === 'structure.unknown-block' &&
      err.detail.file === 'm1.ashfox',
  );
}

// Authored interior tiles are diagnostics even when no box happens to use them.
{
  const src = `ashfox 1
structure probe {
  size = (9b, 6b, 9b);
  palette { wall = "minecraft:stone_bricks"; plank = "minecraft:oak_planks"; }
  floor f0 {
    y = 0b; height = 5b;
    room hall {
      from = (1b, 1b); size = (7b, 7b); kind = living; plinth = wall; floor = plank; wall = wall; ceiling = plank;
      interior {
        dna { arch = industrial; mood = warm_hearth; }
        architecture { floor_pattern = plank; baseboard = stone_plinth; wainscot = paneled; ceiling = flat; trim_tile = "rusted_iro"; }
      }
    }
  }
}`;
  assert.throws(
    () => compileOne(src),
    (err: unknown) =>
      err instanceof StructureInputError &&
      err.detail.code === 'structure.unknown-tile' &&
      String(err.detail.actual).includes('Did you mean "rusted_iron"'),
  );
  assert.ok(compileOne(src.replace('rusted_iro"', 'rusted_iron"')).grid.states.length > 1);
}

console.log('block semantics authority tests ok');
