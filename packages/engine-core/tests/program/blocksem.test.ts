import { readPaletteState as asState } from '../../src/project/structure/block';
import { literal } from '../support/blocks';
import { cell } from '../support/blocks';
import { blockNames } from '../support/blocks';
import { resolveStructureUnitDesigns } from '../../src/compiler/structure/designResolve';
import { preparePaletteEntry, resolvePaletteEntry } from '../../src/compiler/structure/ops/jigsaw';
import { seededNoise } from '../../src/compiler/structure/weather/weatherCtx';
import { testSurfaceCatalog, testStructureCatalog } from '../support/look';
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
  createEvalState,
  prepareWeightedPalette,
  emitRegionOp,
  type FrameTransform,
  composeFrames,
  applyLinear,
} from '../../src/compiler/structure/weather/weathering';
import { StructureInputError, type IntVec3 } from '../../src/project/structure/contract';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import {
  isKnownTile,
  knownTileIds,
  tileMeanSrgb,
  tileSemantics,
} from '../../src/compiler/structure/tiles/tileSemantics';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import { buildPlayableStructureMeta } from '../../src/compiler/structure/meta/playableMeta';
import { surfaceOf } from '../../src/compiler/surface/surfaceLookup';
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
  return compileStructureUnits(testStructureCatalog, file, units, {}, (_o, s) => s);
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
      return { state: asState('minecraft:oak_log[axis=x]'), assetAlias: alias };
    },
    (_pos, state, asset) => {
      assert.deepEqual(state, asState('minecraft:oak_log[axis=z]'));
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
  const seen = new Set<string>();
  for (let i = 0; i < 32; i++) {
    const noise = seededNoise(404, i % 8, Math.floor(i / 16), Math.floor(i / 8) % 2);
    const expected = noise <= 0.5 ? 'minecraft:stone' : 'minecraft:tuff';
    assert.equal(literal(grid.states[grid.voxels[i]!]!), expected);
    seen.add(expected);
  }
  assert.equal(seen.size, 2);
}
{
  const file = 'mixed.ashfox';
  const unit = parseStructureSource(structureWith('wall="minecraft:stone";'), file);
  const relative = (_: string, path: string) => path;
  const { units } = resolveStructureUnitDesigns(new Map([[file, unit]]), relative);
  for (const volume of [32, 131072]) {
    let reads = 0,
      validations = 0;
    const entries = Array.from({ length: 256 }, (_, i) => ({
      get state() {
        validations++;
        return i % 2 ? 'minecraft:stone' : 'minecraft:tuff';
      },
      get weight() {
        reads++;
        return 1;
      },
    }));
    const root = { ...units.get(file)!, palette: { wall: { kind: 'mix' as const, entries } } };
    const state = createEvalState(testStructureCatalog, file, new Map([[file, root]]), relative);
    const sample = preparePaletteEntry(state, 'wall', file);
    assert.ok(typeof sample === 'function');
    for (let i = 0; i < volume; i++) {
      const pos: IntVec3 = [i % 64, i >>> 12, (i >>> 6) % 64];
      const bucket = Math.ceil(seededNoise(state.seed, ...pos) * 256);
      const expected = bucket > 0 && bucket % 2 === 0 ? 'stone' : 'tuff';
      assert.equal(sample(pos).state.block, expected);
    }
    resolvePaletteEntry(state, 'wall', file);
    assert.equal(reads, 256);
    assert.equal(validations, 256);
  }
}
// The third cumulative limit equals the sample, but subtraction leaves a positive remainder.
{
  const target = seededNoise(2, 0, 0, 0);
  const entries = [0.1, 0.2, target - (0.1 + 0.2), 1 - target].map((weight, i) => ({
    state: { block: String(i) },
    weight,
  }));
  const pick = prepareWeightedPalette(entries, 2, () => {});
  assert.equal(pick([0, 0, 0]).state.block, '3');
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
      return { state: asState('minecraft:stone'), assetAlias: key };
    },
    (pos, state, alias) => {
      assert.deepEqual(state, asState('minecraft:stone'));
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
          return { state: asState('minecraft:stone'), assetAlias: null };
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
  assert.equal(grid.voxels.filter((id) => grid.states[id]?.block === 'tuff').length, 40);
}

// Every minecraft: block the std library and showcase author must resolve directly.
{
  const files = [
    ...collectAshfox(path.join(REPO_ROOT, 'packages/library/std')),
    ...collectAshfox(path.join(REPO_ROOT, 'docs/showcase')),
  ];
  assert.ok(files.length > 100, `expected std+showcase sources, got ${files.length}`);
  const missing = new Set<string>();
  for (const file of files) {
    for (const m of fs
      .readFileSync(file, 'utf8')
      .matchAll(/"(minecraft:[a-z0-9_]+(\[[^\]"]*\])?)"/g)) {
      if (
        m[1] !== 'minecraft:air' &&
        !testStructureCatalog.blocks.has(m[1]!.slice(10).split('[')[0]!)
      )
        missing.add(`${m[1]} (${path.relative(REPO_ROOT, file)})`);
    }
  }
  assert.deepEqual([...missing], [], 'std/showcase blocks missing from the catalog');
}

// The tile catalog is closed both ways: painted <=> has semantics.
{
  for (const id of knownTileIds(testSurfaceCatalog)) assert.ok(surfaceOf(testSurfaceCatalog, id));
  for (const id of knownTileIds(testSurfaceCatalog)) {
    const sem = tileSemantics(testSurfaceCatalog, id);
    if (/metal|steel/.test(sem.pbr)) assert.equal(sem.material, 'metal', id);
  }
  assert.equal(isKnownTile(testSurfaceCatalog, 'water'), false);
}

// Every block descriptor references known tiles and derives `light` from `emissive`.
for (const name of blockNames()) {
  const d = describeBlockState(cell(name));
  for (const face of [d.top, d.side, d.bottom, d.front])
    assert.ok(isKnownTile(testSurfaceCatalog, face), `${name}: ${face}`);
  assert.equal(d.light, d.emissive !== null, name);
}
// Every catalog stair names a catalog full block as its roof backing.
for (const name of blockNames()) {
  if (describeBlockState(cell(name)).shape !== 'stair') continue;
  const solid = testStructureCatalog.blocks.get(name)?.value.backing;
  assert.ok(solid && describeBlockState(cell(solid)).shape === 'full', `${name} -> ${solid}`);
}
assert.throws(
  () => describeBlockState(cell('minecraft:bedrock')),
  /not in the structure block catalog/,
);

// Std/showcase blocks the old substring fallback mis-resolved now carry their own semantics.
{
  assert.equal(describeBlockState(cell('minecraft:lectern')).interact, 'workstation');
  assert.equal(describeBlockState(cell('minecraft:brewing_stand')).shape, 'boxes');
  const blast = describeBlockState(cell('minecraft:blast_furnace[lit=true]'));
  assert.equal(blast.emissive, 'furnace');
  assert.equal(blast.front, 'furnace_lit');
  assert.equal(describeBlockState(cell('minecraft:cherry_stairs')).side, 'cherry_planks');
  assert.equal(describeBlockState(cell('minecraft:red_terracotta')).side, 'red_terracotta');
  assert.equal(describeBlockState(cell('minecraft:gold_block')).material, 'metal');
  assert.equal(describeBlockState(cell('minecraft:soul_lantern')).emissive, 'soul');
  assert.equal(describeBlockState(cell('minecraft:oak_sign')).passable, true);
}

// Tile mean albedo (the LOD vertex tint) comes from the painted tile: grey masonry stays grey, leaves are green.
{
  for (const id of ['stone_bricks', 'deepslate_bricks', 'stone']) {
    const [r, g, b] = tileMeanSrgb(id, testSurfaceCatalog)!;
    assert.ok(Math.abs(r - b) < 0.06 && Math.abs(r - g) < 0.06, `${id} albedo ${[r, g, b]}`);
  }
  const [lr, lg, lb] = tileMeanSrgb('leaves', testSurfaceCatalog)!;
  assert.ok(lg > lr && lg > lb, 'leaves albedo must be green');
}

// An authored palette name resolves through the same catalog as any other structure.
{
  const source = structureWith('    opaline = "minecraft:stone";').replaceAll(
    '= wall;',
    '= opaline;',
  );
  const grid = compileOne(source).grid;
  const state = grid.states.find((name) => name.block === 'stone');
  assert.ok(state);
  const tile = describeBlockState(state).side;
  assert.equal(tileMeanSrgb(tile, testSurfaceCatalog), tileMeanSrgb('stone', testSurfaceCatalog));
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
    ].map(cell),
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
  const meta = buildPlayableStructureMeta(testSurfaceCatalog, grid, []);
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
  expectUnknown('    wall = "minecraft:bedrock";', 'Block "bedrock"');
  expectUnknown(
    '    wall = mix("minecraft:stone" * 90%, "minecraft:stone_brikcs" * 10%);',
    'Did you mean "stone_bricks"',
  );
  const ok = compileOne(structureWith('    wall = "minecraft:tuff";'));
  assert.ok(ok.grid.states.map(literal).includes('minecraft:tuff'));
}

{
  const frames = ([0, 90, 180, 270] as const).flatMap((rotate) =>
    [false, true].map((mirrorX) => ({ rotate, mirrorX, offset: [5, -1, 7] as const })),
  );
  const p = [2, 3, -4] as const;
  for (const outer of frames)
    for (const inner of frames) {
      const combined = composeFrames(outer, inner);
      assert.deepEqual(applyFrame(p, combined), applyFrame(applyFrame(p, inner), outer));
      assert.deepEqual(applyLinear(p, combined), applyLinear(applyLinear(p, inner), outer));
    }
}

// Validate imported fallbacks and unselected mix options at their owning file.
{
  const mod = (value: string) => `ashfox 1
module m1 {
  palette { p = ${value}; }
  export prefab A { set { at = (0b, 0b, 0b); block = p; } }
}`;
  const root = `ashfox 1
structure s {
  import "./m1.ashfox" as a;
  size = (3b, 3b, 3b);
  place a.A { at = (1b, 1b, 1b); rotate = 0; }
}`;
  const units = new Map([['s.ashfox', parseStructureSource(root, 's.ashfox')]]);
  for (const value of [
    'asset(prop, "minecraft:bogus")',
    'mix("minecraft:stone", "minecraft:bogus" * 0.000001)',
  ]) {
    units.set('m1.ashfox', parseStructureSource(mod(value), 'm1.ashfox'));
    const relative = (_: string, spec: string) => path.posix.normalize(spec);
    assert.throws(
      () => compileStructureUnits(testStructureCatalog, 's.ashfox', units, {}, relative),
      (err: unknown) =>
        err instanceof StructureInputError &&
        err.detail.code === 'structure.unknown-block' &&
        err.detail.file === 'm1.ashfox',
    );
  }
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
