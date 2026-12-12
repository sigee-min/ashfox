import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileStructureUnits,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';
import {
  applyFrame,
  CARVED_AIR,
  pickWeightedState,
  emitRegionOp,
  type FrameTransform,
} from '../../src/compiler/structure/weather/weathering';
import { StructureInputError, type IntVec3 } from '../../src/project/structure/contract';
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
import { buildPlayableStructureMeta } from '../../src/compiler/structure/meta/playableMeta';
import { mock } from 'node:test';
import { buildStructureTileTextures } from '../../src/compiler/structure/mesh/atlas';
import { STRUCTURE_TILE_SPECS } from '../../src/textures/procedural/structureSpecs';
import {
  cachedProceduralStructureTile,
  STRUCTURE_TILE_IDS,
} from '../../src/textures/procedural/structure';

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

for (const alias of [null, 'opal.ashfox#prop']) {
  const from: IntVec3 = [0, 0, 0];
  const to: IntVec3 = [63, 31, 63];
  const frame: FrameTransform = { offset: from, rotate: 90, mirrorX: true };
  let resolutions = 0;
  let writes = 0;
  emitRegionOp(
    { op: 'box', from, to, block: 'timber' },
    from,
    to,
    frame,
    (key) => {
      assert.equal(key, 'timber');
      resolutions++;
      return { state: 'minecraft:oak_log[axis=x]', assetAlias: alias };
    },
    (_pos, state, asset) => {
      assert.equal(state, 'minecraft:oak_log[axis=z]');
      assert.equal(asset, alias);
      writes++;
    },
  );
  assert.equal(resolutions, 1);
  assert.equal(writes, 131072);
}
{
  const from: IntVec3 = [0, 0, 0];
  const to: IntVec3 = [2, 1, 1];
  const frame: FrameTransform = { offset: from, rotate: 90, mirrorX: true };
  let carved = 0;
  emitRegionOp(
    { op: 'carve', from, to },
    from,
    to,
    frame,
    () => assert.fail(),
    (_pos, state, alias) => {
      assert.equal(state, CARVED_AIR);
      assert.equal(alias, null);
      carved++;
    },
  );
  assert.equal(carved, 12);
}
{
  const { grid } = compileOne(`ashfox 1
structure mixed {
  size = (8b, 2b, 2b); seed = 404;
  palette { wall = mix("minecraft:stone" * 50%, "minecraft:tuff" * 50%); }
  box { from = (0b, 0b, 0b); to = (7b, 1b, 1b); block = wall; }
}`);
  const options = ['minecraft:stone', 'minecraft:tuff'].map((state) => ({ state, weight: 0.5 }));
  const seen = new Set<string>();
  for (let i = 0; i < 32; i++) {
    const expected = pickWeightedState(options, 404, [
      i % 8,
      Math.floor(i / 16),
      Math.floor(i / 8) % 2,
    ]);
    assert.equal(grid.states[grid.voxels[i]!], expected);
    seen.add(expected);
  }
  assert.equal(seen.size, 2);
}
type Shell = 'frame' | 'walls' | 'hollow';

const shellReference = (kind: Shell, [xMax, yMax, zMax]: IntVec3, frame: FrameTransform) => {
  const cells: IntVec3[] = [];
  for (let y = 0; y <= yMax; y++) {
    for (let z = 0; z <= zMax; z++) {
      for (let x = 0; x <= xMax; x++) {
        const sides = Number(x === 0 || x === xMax) + Number(z === 0 || z === zMax);
        const ends = Number(kind !== 'walls' && (y === 0 || y === yMax));
        if (sides + ends >= (kind === 'frame' ? 2 : 1)) cells.push(applyFrame([x, y, z], frame));
      }
    }
  }
  return cells;
};

const checkShell = (kind: Shell, max: IntVec3, frame: FrameTransform) => {
  const expected = shellReference(kind, max, frame);
  const min: IntVec3 = [0, 0, 0];
  const resolved: IntVec3[] = [];
  const written: IntVec3[] = [];
  // Count shape lookups to catch rejected volume candidates even when writes match.
  let lookups = 0;
  emitRegionOp(
    {
      get op() {
        lookups++;
        return kind;
      },
      block: 'opal_lattice',
      from: max,
      to: min,
    },
    max,
    min,
    frame,
    (key) => (pos) => {
      assert.equal(key, 'opal_lattice');
      resolved.push(pos);
      return { state: 'minecraft:stone', assetAlias: key };
    },
    (pos, state, alias) => {
      assert.equal(state, 'minecraft:stone');
      assert.equal(alias, 'opal_lattice');
      written.push(pos);
    },
  );
  assert.deepEqual(resolved, expected);
  assert.deepEqual(written, expected);
  assert.ok(
    lookups <= 2 * expected.length + 2,
    `${kind}: ${lookups} lookups for ${expected.length} cells`,
  );
};

for (const kind of ['frame', 'walls', 'hollow'] as const) {
  checkShell(kind, [63, 31, 63], {
    offset: [0, 0, 0],
    rotate: 0,
    mirrorX: false,
  });
  for (const rotate of [0, 90, 180, 270] as const) {
    for (const max of [
      [5, 3, 4],
      [0, 4, 5],
      [4, 0, 3],
      [3, 4, 0],
      [0, 0, 4],
      [0, 0, 0],
    ] as const) {
      checkShell(kind, max, { offset: [7, -2, 9], rotate, mirrorX: true });
    }
  }
}

{
  const from: IntVec3 = [0, 0, 0];
  const to: IntVec3 = [4, 3, 2];
  let writes = 0;
  assert.throws(
    () =>
      emitRegionOp(
        { op: 'frame', from, to, block: 'opal_lattice' },
        from,
        to,
        { offset: from, rotate: 0, mirrorX: false },
        () => () => {
          if (writes === 3) throw new Error('palette failure');
          return { state: 'minecraft:stone', assetAlias: null };
        },
        () => {
          writes++;
        },
      ),
    /palette failure/,
  );
  assert.equal(writes, 3);
}

{
  const { grid } = compileOne(`ashfox 1
structure opal_court {
  size = (5b, 4b, 5b);
  palette { opal_lattice = "minecraft:tuff"; }
  frame { from = (4b, 3b, 4b); to = (0b, 0b, 0b); block = opal_lattice; }
}`);
  assert.equal(grid.voxels.filter((id) => grid.states[id] === 'minecraft:tuff').length, 40);
}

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
  assert.deepEqual([...knownTileIds()].sort(), [...STRUCTURE_TILE_IDS].sort());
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

// Tile mean albedo (the LOD vertex tint) comes from the painted tile: grey masonry stays grey, leaves are green.
{
  for (const id of ['stone_bricks', 'deepslate_bricks', 'stone']) {
    const [r, g, b] = tileMeanSrgb(id, 1)!;
    assert.ok(Math.abs(r - b) < 0.06 && Math.abs(r - g) < 0.06, `${id} albedo ${[r, g, b]}`);
  }
  const [lr, lg, lb] = tileMeanSrgb('leaves', 1)!;
  assert.ok(lg > lr && lg > lb, 'leaves albedo must be green');
}

// One catalog of means fits. Touching the oldest entry protects it on overflow.
{
  const capacity = knownTileIds().length;
  const stone = (seed: number) => tileMeanSrgb('stone', 300000 + seed);
  const hot = stone(0);
  const cold = stone(1);
  assert.ok(hot && cold);
  assert.notDeepEqual(hot, cold);
  const invariant = tileMeanSrgb('smooth_stone', 0);
  assert.ok(invariant);
  for (let seed = 2; seed < capacity - 1; seed++) {
    stone(seed);
    assert.equal(tileMeanSrgb('smooth_stone', seed), invariant);
  }
  assert.throws(() => tileMeanSrgb('unlisted_opaline_tile', 0), /no semantics entry/);
  assert.equal(stone(0), hot);
  const late = stone(capacity - 1);
  assert.equal(stone(capacity - 1), late);
  assert.equal(stone(0), hot);
  const rebuilt = stone(1);
  assert.notEqual(rebuilt, cold);
  assert.deepEqual(rebuilt, cold);
  for (let seed = capacity; seed < 2 * capacity; seed++) stone(seed);
  assert.notEqual(stone(0), hot);
  assert.deepEqual(stone(0), hot);
}

// An authored palette name resolves through the same catalog as any other structure.
{
  const source = structureWith('    opaline = "minecraft:stone";').replaceAll(
    '= wall;',
    '= opaline;',
  );
  const grid = compileOne(source).grid;
  const state = grid.states.find((name) => name === 'minecraft:stone');
  assert.ok(state);
  const tile = describeBlockState(state).side;
  assert.equal(tileMeanSrgb(tile, grid.seed), tileMeanSrgb('stone', grid.seed));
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

// A 128px surface retains 33 bytes per pixel across all seven planes.
{
  const surface = (seed: number) => cachedProceduralStructureTile('stone', 128, 100000 + seed);
  const capacity = Math.floor((64 * 1024 * 1024) / (128 * 128 * 33));
  const first = surface(0);
  const second = surface(1);
  for (let i = 2; i < capacity; i++) surface(i);
  assert.equal(surface(0), first);
  const late = surface(capacity);
  assert.equal(surface(capacity), late);
  assert.equal(surface(0), first);
  const rebuilt = surface(1);
  assert.notEqual(rebuilt, second);
  assert.deepEqual(rebuilt, second);
}

// Exercise the internal caches without a caller map. Three RGBA planes fill 48 MiB at 256 tiles.
{
  const tile = (seed: number) =>
    buildStructureTileTextures([{ layer: 'opaque', tileId: 'stone' }], 2, 200000 + seed)
      .struct_opaque_stone!;
  const first = tile(0);
  const second = tile(1);
  for (let i = 2; i < 256; i++) tile(i);
  assert.equal(tile(0).pbr, first.pbr);
  tile(256);
  assert.equal(tile(0).pbr, first.pbr);
  assert.notEqual(tile(1).pbr, second.pbr);
  for (let i = 257; i <= 512; i++) tile(i);

  const raster = mock.method(STRUCTURE_TILE_SPECS.stone!, 'sample');
  try {
    raster.mock.mockImplementationOnce(() => {
      throw new Error('stone raster failed');
    });
    assert.throws(() => tile(513), /stone raster failed/);
    raster.mock.resetCalls();
    const late = tile(513);
    assert.equal(raster.mock.callCount(), 128 * 128);
    assert.equal(tile(513).pbr, late.pbr);
    const surface = cachedProceduralStructureTile('stone', 128, 200513);
    assert.equal(cachedProceduralStructureTile('stone', 128, 200513), surface);
    assert.equal(raster.mock.callCount(), 128 * 128);
    const rebuilt = tile(1);
    assert.equal(raster.mock.callCount(), 2 * 128 * 128);
    assert.notEqual(rebuilt.pbr, second.pbr);
    assert.deepEqual(rebuilt, second);
  } finally {
    raster.mock.restore();
  }
}

console.log('block semantics authority tests ok');
