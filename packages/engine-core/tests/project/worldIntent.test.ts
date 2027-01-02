import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { regionalTile } from '../../src/compiler/world/regional';
import { openWorld, COAST_TERRAIN, STREETS } from '../../../sdk/tests/support/regionalworld';
import * as wi from '../../src/project/world/intent';
import { fieldsForBlock } from '../../src/project/world/intent/schema';
import { registerTest } from '../support/pending';
import { loadStdLibsCached, standardFixture } from '../support/stdlibs';

const kit = (id: string) => `ashfox 1
module ${id} {
  import "std/structure/block/solids" as solids;
  import "./gull.ashfox" as gull; import "std/structure/block/shapes" as shapes;
  import "std/world/surface/terrain" as ground; import "./flora.ashfox" as flora;
  import "std/core/ambience/presets" as beds; import "std/asset/tree/blossom_maple" as trees;
  export terrain surface {
    base = 8m; relief = 6m; sea = 4m; top = flora.moss; soil_depth = 2m; shore_width = 3b;
    rock = ground.AlpineRockSurface; rock_slope = 1; bed = lawn; shore = ground.BeachSandSurface;
    landform cove { kind = basin; at = (0m, 0m); radius = 60m; delta = 8m; retain_water = false; } }
  export surface paving {
    layer dirt { block = solids.block_dirt; weight = 6; edge = 2; }
    layer grass { block = solids.block_grass_block; weight = 1; edge = 6; }
    layer stones { block = solids.block_gravel; weight = 2; edge = 1; }
  }
  export surface paved { layer stone { block = solids.block_stone_bricks; weight = 1; } decoration { use = light; density = 0.1; } }
  export design grit : block { form = full; surface = sand; } export surface o = o;
  export surface boards { patch = 5b; layer sand { block = grit; weight = 4; }
    layer planks { block = solids.block_oak_planks; weight = 2; edge = 0; } }
  export surface metal { layer plate { block = solids.block_iron_block; weight = 1; edge = 0.5; } }
  export surface lane { layer plate { block = solids.block_gravel; weight = 1; } }
  export surface lawn { layer turf { block = solids.block_grass_block; weight = 1; }
    decoration { use = flora.tuft; density = 0.15; } }
  export structure unit = "./house.ashfox" { plinth = 2b; foundation = lawn; vines = [east]; }
  export structure annex = "./house.ashfox" { plinth = 0b; vines = []; }
  export prop light = "./gull.ashfox"; export prop prop = light; export prop maple = trees.maple_autumn;
  export design flyer : animal {
    model = gull; speed = 1; flight_clearance = 4b; }
  export design profile : quality_profile { base = balanced; }
  export look look { preset = sunlit_voxel; }  export audio audio { rule shore { preset = beds.OceanSurf;
    near_water = 12m; above = -2m; below = 30m; stages = [golden_hour, night]; space = outside; } }
  export curve bands { distance = [0b, 40b]; cover = [1, 0.3]; between = step; }
  export street village_lane { width = 3b; bend = 5b; grade = 0.5; headroom = 3b; setback = (0b, 2b);
    shore_limit = 1b; shore_wish = 6b; turn_cost = 7b; span = 24b; crossing_every = 40b; shoulder { width = 1b; surface = lane; }
    junction = lane; crossing = lane; stair = lane; lot_edge = hedge;
    edges = [lamps, hedge]; verge { width = 1b; surface = lawn; } sidewalk { width = 1b; surface = paving; rise = 0.5b; }
    steps { flight = 8b; landing = (3b, 7b); bank = lawn; } end { square = nook; size = (7b, 7b); }
    junction_square { square = nook; size = (9b, 9b); rank = central; arms = 3; } }
  export edge lamps { at = [curb]; side = alternate; spacing = (5b, 9b); order = even; attach = ground;
    clear = 1b; post = maple; item lamp { use = light; weight = 1; } }
  export edge hedge { at = [lot]; side = both; density = 1; group = (2, 4); order = mixed;
    attach = ground; clear = 0b; item a { use = light; weight = 3; }
    item b { use = prop; weight = 1; } }
  export edge ivy { at = [wall_foot]; side = water; density = 0.2; order = even; attach = wall;
    from = top; reach = (1b, 4b); clear = 0b; item leaf { use = light; weight = 1; } }
  export square nook { field = boards; center = light; bypass = 3b; outside = hedge;
    ring curb { width = 1b; surface = paving; edges = hedge; opening = 2b; } }
}`;
const files = new Map<string, { path: string; source: string }>();
const put = (path: string, source: string) => files.set(path, { path, source });
for (const [spec, source] of loadStdLibsCached()) put(virtualLibraryLogicalPath(spec), source);
const { packages, read, resolve } = standardFixture(files);
const inn = '../../../../docs/showcase/assets/structures/harbor/harbor_inn.ashfox';
put('house.ashfox', readFileSync(require.resolve(inn), 'utf8').replace('(1b, 2b)', '(2b, 2b)'));
for (const name of ['gull', 'lamp', 'shrub']) put(`${name}.ashfox`, `ashfox 1 model ${name} {}`);
put(
  'flora.ashfox',
  `ashfox 1 module flora { import "std/world/surface/terrain" as ground;
  export surface moss = ground.MossSurface; export prop tuft = "./gull.ashfox";
  export prop crate = "./house.ashfox"; export actor bird = "./gull.ashfox"; }`,
);
const solved = new Map<string, wi.WorldSolvedStructure>();
const solveStructure = (path: string) => {
  const built = () => compileDirectoryStructure(files, path, evaluateStructureQuality, packages);
  return solved.get(path) ?? solved.set(path, built().structure.grid).get(path)!;
};
const load = (path: string, source: string) =>
  wi.readWorldPack(source, path, { read, resolve, solveStructure });
const pack = (path: string, source: string) => load(path, source).pack!.module;
const changed = (from: string, to: string) => pack('kit.ashfox', kit('s').replace(from, to));
const forward = (path: string, to: string, body = 'export structure unit = f.unit;') =>
  pack(path, `ashfox 1 module m { import "${to}" as f; ${body} }`);
const ALL =
  'surface:terrain paving:surface unit:structure prop:prop flyer:actor look:look profile:quality audio:audio bands:curve village_lane:street nook:square';
const relay = (path: string, as: string, to = './kit.ashfox') =>
  forward(path, to, ALL.replace(/(\w+):(\w+)/g, `export $2 ${as}$1 = f.$1;`));
const PACK_BAD: [string, string, string][] = [
  ['export prop light', 'export gadget light', 'world.unknown-kind'],
  ['export prop prop', 'export prop light', 'world.pack-ambiguous-export'],
  ['= "./house.ashfox"', '= "./gull.ashfox"', 'world.pack-wrong-target'],
  ['import "./gull.ashfox" as gull;', '', 'world.pack-missing'],
  ['patch = 5b', 'patch = 65b', 'world.out-of-range'],
  ['= 4b', '= 4s', 'world.invalid-flight-clearance'],
  ['= 4b', '= 0m', 'world.invalid-flight-clearance'],
  ['flight_clearance = 4b;', '', 'world.invalid-flight-behaviour'],
  ['speed = 1;', 'speed = 1; dwell = 2;', 'world.invalid-flight-behaviour'],
  ['speed = 1;', 'speed = 1; daylight = true;', 'world.invalid-flight-behaviour'],
  ['= flora.moss', '= surface', 'world.wrong-export-kind'],
  ['= flora.moss', '= o', 'world.pack-cyclic-export'],
  ['solids.block_dirt;', 'solids.block_nothing;', 'world.pack-missing-export'],
  ['solids.block_dirt;', 'shapes.block_oak_stairs;', 'world.wrong-export-kind'],
  ['export surface paved', 'export surface bare {} export surface paved', 'world.missing-block'],
  ['_iron_block; weight = 1;', '_iron_block; weight = 0;', 'world.empty-share'],
  ['layer grass', 'layer dirt', 'world.duplicate-block'],
  ['top = flora.moss;', '', 'world.missing-field'],
  ['rock_slope = 1;', '', 'world.missing-field'],
  ['= flora.moss', '= solids.block_dirt', 'world.wrong-export-kind'],
  ['shore_width = 3b', 'shore_width = 3', 'world.missing-unit'],
  ['shore_width = 3b', 'shore_width = 65b', 'world.out-of-range'],
  ['= flora.tuft', '= flora.bird', 'world.wrong-export-kind'],
  ['= flora.tuft', '= flora.crate', 'world.pack-wrong-target'],
  ['density = 0.15', 'density = 1.5', 'world.out-of-range'],
  ['kind = basin;', 'kind = ridge;', 'world.retain-water-on-ridge'],
  ['= beds.OceanSurf', '= beds.SoundWaters', 'world.pack-missing-export'],
  ['cover = [1, 0.3]', 'cover = [1]', 'world.invalid-curve'],
  ['distance = [0b, 40b]', 'distance = [40b, 0b]', 'world.invalid-curve'],
  ['setback = (0b, 2b)', 'setback = (2b, 0b)', 'world.out-of-range'],
  ['foundation = lawn; ', '', 'world.missing-field'],
  ['rise = 0.5b', 'rise = 0.25b', 'world.invalid-street'],
  ['bypass = 3b; ', '', 'world.invalid-square'],
  ['edges = hedge; opening', 'opening', 'world.missing-field'],
  ['width = 3b; bend', 'bend', 'world.invalid-street'],
  [
    'width = 3b; bend',
    'width = 4b; band w { offset = 1b; width = 2b; surface = lane; } bend',
    'world.invalid-street',
  ],
  [
    'width = 3b; bend',
    'profile { distance = [8b, 8b]; width = [3b, 3b]; } bend',
    'world.invalid-street',
  ],
  [
    'shoulder {',
    'band w { offset = 2b; width = 1b; surface = lane; } shoulder {',
    'world.invalid-street',
  ],
  ['from = top; ', '', 'world.invalid-edge'],
  ['= trees.maple_autumn', '= trees.maple_winter', 'world.pack-missing-export'],
  ['shore_wish = 6b', 'shore_wish = 0b', 'world.invalid-street'],
  ['spacing = (5b, 9b);', '', 'world.invalid-edge'],
  ['steps { flight = 8b; landing = (3b, 7b); bank = lawn; }', '', 'world.missing-block'],
  ['stair = lane;', '', 'world.missing-field'],
  ['end { square = nook;', 'end { square = paving;', 'world.wrong-export-kind'],
  ['plinth = 2b;', '', 'world.missing-field'],
  ...['4.6b,4b,4b 16b', '4b,4.6b,4b 16b', '4b,4b,4.6b 16b', '4b,4b,4b 8.5b'].map((row) => {
    const [width, end] = row.split(' ');
    const to = `profile { distance = [0b, 4b, ${end}]; width = [${width}]; } bend`;
    return ['width = 3b; bend', to, 'world.invalid-int'] as [string, string, string];
  }),
];
const PLACED_BAD: [string, string, string][] = [
  [
    'terrain ground {',
    'terrain ground { volume runaway { op = subtract; low = (-65536b, 0b, 0b); high = (1b, 2b, 1b); }',
    'world.out-of-range',
  ],
  ...['width = [1b]', 'width = [1b, 9b]', 'width = [1b, 1b]; headroom = [4b, 4b]'].map(
    (profile, i): [string, string, string] => [
      'terrain ground {',
      `terrain ground { volume cut { op = subtract; shape = sweep; low = (-4b, 0b, -2b); high = (4b, 3b, 2b);
        axis_x = [-2b, 2b]; axis_z = [0b, 0b]; floor = [0b, 0b]; ${profile}; ${i < 2 ? 'headroom = [2b, 2b];' : ''} }`,
      'world.invalid-volume',
    ],
  ),
  [
    'terrain ground {',
    'terrain ground { volume shelf { op = union; low = (-1b, -0.5b, 0b); high = (1b, 1b, 2b); period = 1025b; noise = 1b; }',
    'world.out-of-range',
  ],
  ['kit.unit', 'kit.nope', 'world.pack-missing-export'],
  ['kit.unit', '[kit.unit]', 'world.invalid-list'],
  ['kit.unit', '[]', 'world.invalid-list'],
  ['kit.unit', '[kit.unit, kit.light]', 'world.wrong-export-kind'],
  ['use = kit.light;', 'use = kit.flyer; support = land;', 'world.support-on-flyer'],
  ['spacing = 12b;', 'spacing = 12b; count = 3;', 'world.invalid-populate'],
  ['preview map', 'preview street', 'world.duplicate-block'],
  ['camera = top;', 'camera { fov = 200; }', 'world.invalid-camera'],
  ['camera = perspective;', 'camera = perspective; quality = cinema;', 'world.invalid-enum'],
  ['target = (0m, 10m, 0m);', 'target = (48m, 30m, 60m);', 'world.view-without-direction'],
  ['target = (0m, 10m, 0m);', '', 'declaration.contract'],
];
const B = `ashfox 1\nworld w { import "./kit.ashfox" as k; import "./alt.ashfox" as a; seed = 1; block = 1m; eye_above = 8m; travel = (128m, 128m); projection_scale = 425;\n look = k.look; quality = k.profile; audio = k.audio;\n terrain g { preset = k.surface; cover_patch_period = 9b; river_widths = [1m, 8m, 40m]; size = (128m, 128m); datum = 0m; at = (0m, 0m, 0m); frame = world; } terrain g2 { preset = k.surface; size = (32m, 32m); at = (0m, 0m, 0m); frame = world; priority = 1; boundary = polygon; boundary_x = [-8b, 8b, 0b]; boundary_z = [-8b, -8b, 8b]; weight = 0; transition = 0b; climate = (0, 50); altitude = (-5b, 20b); depth = (0b, 10b); erosion = 0; terrace = 4b; phase = 0b; axis_x = [0b, 4b]; axis_z = [1b, 8b]; width = [1b, 4b]; relief = [-2b, 4b]; falloff = [1, 2]; }\n zone z { on = g; scale = medium; density = k.bands; civic = q; loops = 0.5; walk_width = 2; walk_surface = k.paving; size = (64m, 64m); at = (0b, 0b); frame = terrain; } zone z2 { on = g; scale = medium; density = k.bands; civic = q3; loops = 1; walk_width = 1; walk_surface = k.paving; }\n plaza q2 { in = z; size = (16b, 16b); style = k.nook; } plaza q { in = z; size = (16b, 16b); at = (0b, 0b); frame = zone; tolerance = 6b; links = [p]; style = k.nook; } plaza q3 { in = z2; size = (16b, 16b); style = k.nook; }\n path p { in = z; rank = local; from = q; to = q; links = [q]; street = k.village_lane; surface = k.paving; pier = k.paving; } path p2 { in = z; rank = local; street = k.village_lane; surface = k.paving; }\n preview v { camera = front; at = (48m, 30m, 60m); target = (0b, 10b, 0b); size = (640, 360); stage = noon; weather = rain; rain = 0.5; wetness = 0.5; look = golden_hour; quality = mobile; background = transparent; camera { fov = 60; ev_compensation = -1; } }\n place h { in = z; use = k.unit; count = 2; front = p; side = water; support = land; }\n at pinned { use = k.prop; position = (-16.25b, 1.5b, 0b); facing = west; mount = floor; }\n populate d { along = p; use = k.prop; spacing = 8b; support = land; } populate d2 { in = z; use = k.prop; density = 0.2; } populate d3 { in = z; use = k.flyer; count = 4; } }`;
const S = `ashfox 1
world delta {
  import "./kit.ashfox" as kit;
  seed = 17;
  block = 1m;
  terrain ground { preset = kit.surface; size = (512m, 512m); }
  zone core { on = ground; scale = small; density = kit.bands; loops = 0.25; civic = market; walk_width = 2; walk_surface = kit.lane; }
  path spine { in = core; rank = local; street = kit.village_lane; surface = kit.lane; }
  plaza market { in = core; size = (9b, 9b); style = kit.nook; }
  place homes { in = core; use = kit.unit; count = 8; front = spine; }
  populate lights { along = spine; use = kit.light; spacing = 12b; }
  preview street { camera = perspective; at = (48m, 30m, 60m); target = (0m, 10m, 0m); }
  preview map { camera = top; size = (1024, 1024); }
}`;
const LK = new Set('symbol on in front along from to civic'.split(' '));
const DK = new Set('span fieldSpans name alias packPath id'.split(' '));
const go = (src: string, ps: readonly wi.WorldPackModule[], path = 't.ashfox') => {
  const { draft, diagnostics } = wi.parseWorldIntent(src, path);
  return draft ? wi.resolveWorldIntent(draft, ps, resolve) : { intent: null, diagnostics };
};
const norm = (w: wi.WorldIntent) => {
  const m = new Map<string, string>();
  const id = (s: string) => m.get(s) ?? (m.set(s, `S${m.size}`), m.get(s)!);
  const f = (k: string, v: unknown) => (DK.has(k) ? undefined : LK.has(k) ? id(v as string) : v);
  return JSON.stringify(w, (k, v) => (k === 'links' ? v.map(id) : f(k, v)));
};
const V =
  'int=2|number=0.7|length=2m|height=-0.5m|dist=10b|size2=(256m,128m)|coord2=(2b,2b)|coord3=(2m,1m,-2m)';
const VAL = new Map(V.split('|').map((x) => x.split('=') as [string, string]));
const alt = (sp: wi.WorldFieldSpec, c: string): string => {
  if (sp.valueKind === 'numberList') return c.replace(/-?\d+/, (v) => String(Number(v) + 1));
  if (sp.valueKind === 'range') return c.includes('b') ? '(1b, 12b)' : '(12, 90)';
  if (sp.valueKind === 'height' && sp.units?.[0] === 'block') return '1b';
  if (sp.enumValues) return sp.enumValues.find((v) => v !== c)!;
  if (sp.localRefs) return sp.valueKind === 'refList' ? `[${c.slice(1, -1)}2]` : `${c}2`;
  if (sp.valueKind === 'size2' && sp.units?.[0] !== 'metre')
    return sp.units?.[0] === 'plain' ? '(320,200)' : '(20b,16b)';
  const v = VAL.get(sp.valueKind)!;
  return v === c ? (sp.valueKind === 'int' ? '3' : '0.4') : v;
};
const BAD =
  'civic = market;~~world.missing-field|civic = market;~civic = square;~world.dangling-ref|front = spine;~front = market; side = water;~world.side-without-path|front = spine;~side = water;~world.side-without-path|path spine~widget spine~world.unknown-block|(512m, 512m)~(512, 512)~world.missing-unit|12b~12block~program.invalid-number-unit|12b~12s~world.invalid-unit|(512m, 512m)~(512b, 512b)~world.unexpected-unit|seed = 17;~seed = 17; seed = 18;~world.duplicate-field|kit.unit~nope.unit~world.unknown-pack|on = ground;~on = nope;~world.dangling-ref|rank = local;~rank = highway;~world.invalid-enum|rank = local;~rank = central;~world.illegal-rank| walk_width = 2;~~world.missing-field|walk_width = 2;~walk_width = 0;~world.out-of-range|count = 8;~count = 0;~world.out-of-range|count = 8;~count = 2.5;~world.invalid-int|block = 1m;~block = 3m;~world.invalid-block-size|block = 1m;~block = 8m;~world.invalid-block-size|spacing = 12b;~~world.missing-field|size = (512m, 512m);~size = (512m, 512m); at = (0m, 0m, 0m);~world.missing-frame|size = (512m, 512m);~size = (512m, 512m); frame = world;~world.orphan-frame|loops = 0.25;~loops = 0.25; at = (0b, 0b);~world.missing-frame|loops = 0.25;~loops = 0.25; frame = terrain;~world.orphan-frame|loops = 0.25;~~world.missing-field|path spine {~plaza spine { in = core; size = (4b, 4b); } path spine {~world.duplicate-block|rank = local;~rank = local; from = spine;~world.self-ref|along = spine; use = kit.light; spacing = 12b;~in = core; use = kit.light;~world.missing-field|along = spine; use = kit.light; spacing = 12b;~in = core; use = kit.light; density = 0.2; count = 2;~world.invalid-populate|along = spine; use = kit.light; spacing = 12b;~along = spine; in = core; use = kit.light; spacing = 12b;~world.invalid-populate|along = spine; use = kit.light; spacing = 12b;~along = spine; in = core; use = kit.light; spacing = 12b; density = 0.2;~world.invalid-populate'
    .split('|')
    .map((r) => r.split('~') as [string, string, string]);
const G = 'medieval_harbor modern_city desert_outpost orbital_base forest unseen'.split(' ');
/** The paving of every ground cell of a flat world with one profiled, twice banded street. */
const banded = (ends: string, z: number) => {
  const plaza = (id: string, x: number, z: number) =>
    `plaza ${id} { in = core; size = (7b, 7b); at = (${x}b, ${z}b); frame = zone; style = k.yard; }`;
  const { plan } = openWorld({
    'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
      import "std/structure/block/solids" as s; ${COAST_TERRAIN}
      export terrain flat { base = 7m; relief = 0m; sea = 4m; top = ground.GrassTopSurface; }
      export surface wear { layer a { block = s.block_oak_planks; weight = 1; } }
      ${STREETS.replace(
        'width = 3b;',
        'profile { distance = [0b, 24b, 48b]; width = [4b, 5b, 4b]; }',
      ).replace(
        'shoulder {',
        `band l { offset = -1b; width = 1b; surface = wear; }
        band r { offset = 1b; width = 1b; surface = wear; } shoulder {`,
      )} }`,
    'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 3; block = 1m;
      eye_above = 32m; travel = (128m, 128m); projection_scale = 16;
      terrain ground { preset = k.flat; size = (128m, 128m); }
      zone core { on = ground; scale = medium; density = k.inner; loops = 0; walk_width = 2; walk_surface = k.gravel; civic = a; }
      ${plaza('a', -48, -16)} ${plaza('b', 48, z)}
      path main { in = core; rank = local; street = k.lane; surface = k.gravel; ${ends} }
      preview map { at = (0m, 30m, 40m); target = (0m, 0m, 0m); } }`,
  }).layOut();
  return new Map(
    [...plan.tiles.keys()]
      .flatMap((key) => {
        const [tx, tz] = key.split(',').map(Number) as [number, number];
        return regionalTile(plan, { tx, tz }).ground;
      })
      .map((c) => [`${c.x},${c.z}`, c] as const),
  );
};

const run = async (): Promise<void> => {
  // The widths 4, 5, 4 and both bands follow the line through its bend.
  const bent = banded('from = a; to = b;', 16);
  const way = [...bent.values()].filter((c) => /street|crossing/.test(c.surface));
  const across = (x: number) => way.filter((c) => c.x === x).length;
  assert.deepEqual([-40, -24, 0].map(across), [4, 5, 4]);
  const strips = new Set(way.flatMap((c) => (c.paving === 'kit.wear' ? [`${c.x},${c.z}`] : [])));
  let pieces = 0;
  for (const seed of strips) {
    pieces += 1;
    const queue = [seed];
    for (const key of queue) {
      strips.delete(key);
      const [x, z] = key.split(',').map(Number) as [number, number];
      for (const n of [`${x + 1},${z}`, `${x - 1},${z}`, `${x},${z + 1}`, `${x},${z - 1}`])
        if (strips.delete(n)) queue.push(n);
    }
  }
  assert.equal(pieces, 2, 'two unbroken bands');
  assert.deepEqual(banded('from = b; to = a;', -16), banded('from = a; to = b;', -16));
  const [P, A] = [pack('kit.ashfox', kit('s')), pack('alt.ashfox', kit('a'))];
  for (const m of [1, 2, 4])
    assert.equal(go(S.replace('block = 1m', `block = ${m}m`), [P]).intent?.blocksPerTile, 64 / m);
  // The guide's own pack with a world that uses it; the guide gate compiles each block alone.
  const page = readFileSync(require.resolve('../../../../docs/language/worlds.md'), 'utf8');
  const shore = pack('shore.ashfox', /^ashfox 1\nmodule shore [^`]+/m.exec(page)![0]);
  const uses = `ashfox 1 world w { import "./shore.ashfox" as s; import "./kit.ashfox" as k; seed = 1; block = 1m;
    look = s.sky; audio = s.tide; terrain g { preset = s.cove; size = (256m, 256m); }
    zone z { on = g; scale = small; density = k.bands; loops = 0; }
    path p { in = z; rank = local; street = k.village_lane; surface = s.lawn; }
    populate l { along = p; use = s.lantern; spacing = 9b; } populate h { in = z; use = s.grazer; count = 2; } }`;
  assert.deepEqual(go(uses, [shore, P]).diagnostics, []);
  assert.deepEqual(
    P.exports
      .find((e) => e.name === 'unit')!
      .ports?.map((p) => [p.id, ...p.cell, p.widthBlocks, p.heightTicks]),
    [
      ['hall_south_door_0', 6, 2, 8, 2, 4],
      ['guests_south_door_1', 6, 12, 8, 1, 4],
    ],
  );
  const { content } = load('kit.ashfox', kit('s')).pack!;
  const mixes = ['paving', 'paved', 'boards', 'metal'].map((name) => {
    const entry = content[name] as Extract<wi.WorldPackContent, { kind: 'surface' }>;
    return `${entry.patchBlocks} ${entry.layers.map((l) => `${l.name}:${l.weight}/${l.edge}`)}`;
  });
  const natural = '3 dirt:6/2,grass:1/6,stones:2/1';
  assert.deepEqual(mixes, [natural, '3 stone:1/1', '5 sand:4/4,planks:2/0', '3 plate:1/0.5']);
  for (const [module, paving] of [
    ['paths', { paved_street: 'CobbleRoadSurface', stone_quay: 'SidewalkPaverSurface' }],
    [
      'masonry',
      {
        brick_field: 'block_bricks',
        flags: 'ArchFlagstoneSurface',
        red_walk: 'block_red_terracotta',
        asphalt: 'AsphaltRoadSurface',
      },
    ],
  ] as const) {
    const file = virtualLibraryLogicalPath('std/world/surface/' + module);
    const surfaces = load(file, files.get(file)!.source).pack!.content;
    if (module === 'masonry') {
      const { foundation } = surfaces;
      assert.ok(foundation?.kind === 'surface');
      assert.equal(foundation.patchBlocks, 4);
      assert.deepEqual(
        foundation.layers.map((layer) => layer.block.name),
        ['block_stone_bricks', 'block_mossy_stone_bricks'],
      );
    }
    for (const [name, block] of Object.entries(paving)) {
      const surface = surfaces[name];
      assert.ok(surface?.kind === 'surface');
      assert.deepEqual([...new Set(surface.layers.map((l) => l.block.name))], [block], name);
    }
  }
  const { surface, lawn } = content as Record<string, { ground?: wi.WorldGround; decoration?: {} }>;
  const roles = Object.values(surface!.ground!).map((ref) => ref.name.replace('Surface', ''));
  assert.equal(roles.join(), 'Moss,Moss,AlpineRock,BeachSand,lawn');
  for (const soil of ['', 'soil = ground.DirtSurface;']) {
    const source = kit('s').replace('rock = ground.AlpineRockSurface;', soil);
    const entry = load('kit.ashfox', source).pack!.content.surface;
    assert.ok(entry?.kind === 'terrain');
    const { top, soil: below, rock } = entry.ground;
    assert.equal(top.name, 'MossSurface');
    assert.deepEqual(rock, below);
    assert.equal(rock.name, soil ? 'DirtSurface' : top.name);
  }
  const retained = [kit('s'), kit('s').replace('retain_water = false;', '')].map((text) => {
    const entry = load('kit.ashfox', text).pack!.content.surface;
    return (entry as { preset: wi.WorldTerrainPreset }).preset.landforms[0]!.retainWater;
  });
  assert.deepEqual(retained, [false, true]);
  const tuft = { path: 'flora.ashfox', name: 'tuft' };
  assert.deepEqual(lawn!.decoration, { use: tuft, source: 'gull.ashfox', density: 0.15 });
  const mixed = go(S.replace('kit.unit', '[kit.unit, kit.annex, kit.annex]'), [P]).intent!;
  assert.equal(mixed.places[0]!.use.map((ref) => ref.id).join(), 's.unit,s.annex,s.annex');
  const [bed] = (content.audio as Extract<wi.WorldPackContent, { kind: 'audio' }>).rules;
  const heard = 'shore OceanSurf 12 -2 30 golden_hour,night outside';
  assert.equal(Object.values({ ...bed!, preset: bed!.preset.name }).join(' '), heard);
  const hops = [P, relay('mid.ashfox', ''), relay('alt.ashfox', 'm_', './mid.ashfox')];
  const drop = (k: string, v: unknown) => (/^(alias|span|fieldSpans)$/.test(k) ? 0 : v);
  const refs = (src: string) => JSON.stringify(go(src, hops).intent, drop);
  assert.equal(refs(B.replace(/= k\./g, '= a.m_')), refs(B));
  const moored = go(S.replace('spacing = 12b', 'count = 6; support = water'), [P]).intent!;
  assert.equal(`${moored.populates[0]!.count} ${moored.populates[0]!.support}`, '6 water');
  assert.equal(wi.worldGeometrySource(S), S.replace(/\n +preview .*/g, ''));
  const flown = S.replace('use = kit.light', 'use = kit.flyer');
  assert.equal(go(flown, [P]).intent!.populates[0]!.use.flightClearanceTicks, 8);
  for (const [from, to, code] of PACK_BAD) {
    const result = load('kit.ashfox', kit('s').replace(from, to));
    const found = result.diagnostics.some((d) => d.code === code && d.path && d.span && d.hint);
    assert.ok(!result.pack && found, `${code}: ${to}`);
  }
  const [s, s2] = [go(S, [P]), go(S.replace('./kit', '../kit'), [P], 'b/w.ashfox')];
  assert.equal(s.intent!.places[0]!.support, 'land');
  const thresholds = { soil_depth: 4, rock_slope: 1, shore_width: 3 };
  assert.deepEqual(s.intent!.terrains[0]!.preset.thresholds, thresholds);
  const rn = S.replace(/world delta|as kit|= kit\.|\b(ground|core|spine|homes|lights)\b/g, (t) =>
    t === 'world delta' ? 'world o' : t === 'as kit' ? 'as pk' : t === '= kit.' ? '= pk.' : `${t}9`,
  );
  assert.ok(!s.diagnostics.length && s.intent!.blocksPerTile === 64 && Object.isFrozen(s.intent));
  const [a, b] = [s.intent!, s2.intent!];
  const seen = a.previews.map((view) => view.properties.at ?? view.properties.camera);
  assert.deepEqual(seen, ['top', [48, 30, 60]]);
  assert.equal(a.symbol + a.places[0]!.symbol, b.symbol + b.places[0]!.symbol);
  assert.equal(norm(a), norm(go(rn, [P]).intent!));
  for (const g of G) {
    const r = go(S.replace('./kit.ashfox', `./${g}.ashfox`), [pack(`${g}.ashfox`, kit(g))]);
    assert.ok(!r.diagnostics.length && r.intent!.places[0]!.use[0]!.id === `${g}.unit`, g);
  }
  for (const shape of ['polygon', 'spline']) {
    const outline = (xs: string, zs: string) =>
      go(
        B.replaceAll('128m', '256m')
          .replace('(32m, 32m)', '(256m, 256m)')
          .replace('polygon', shape)
          .replace('-8b, 8b, 0b', xs)
          .replace('-8b, -8b, 8b', zs),
        [P, A],
      );
    for (const n of [3, 64, 65, 141, 256, 257]) {
      const row = (f: (angle: number) => number) =>
        Array.from({ length: n }, (_, i) => Math.round(100 * f((2 * Math.PI * i) / n)) + 'b').join(
          ',',
        );
      const result = outline(row(Math.cos), row(Math.sin));
      assert.equal(!!result.intent, n <= 256, JSON.stringify(result.diagnostics));
    }
    for (const xs of ['0b,8b', '0b,8.5b,4b', '8b,0b,4b', '0b,0b,4b'])
      assert.equal(outline(xs, '0b,0b,8b').intent, null);
    assert.equal(outline('0b,8b,0b,8b', '0b,8b,8b,0b').intent, null);
    assert.equal(
      !!outline('-20b,20b,20b,1b,1b,-1b,-1b,-20b', '-20b,-20b,20b,20b,-18b,-18b,20b,20b').intent,
      shape === 'polygon',
    );
  }
  const layout = (rules: string) =>
    openWorld({
      'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${COAST_TERRAIN}
    export terrain ice { base = 0m; relief = 0m; sea = 0m; top = ground.SnowTopSurface;
      rock = ground.DarkBasaltSurface; rock_slope = 0.5; soil_depth = 6m; bed = ground.BeachSandSurface; } }`,
      'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 3; block = 0.5m;
    eye_above = 32m; travel = (192m,192m); projection_scale = 107;
    terrain ground { preset = k.coast; size = (192m,192m); ${rules} }
    preview map { at = (0m,30m,10m); target = (0m,0m,0m); } }`,
    }).layOut().plan;
  const bare = layout(''),
    painted = layout(`cover snow { preset = k.ice; elevation = (-2m,6.25m);
    boundary = polygon; boundary_x = [-18m,48m,48m,-18m]; boundary_z = [-4m,-4m,18m,18m];
    exclude_x = [-3m,3m,3m,-3m]; exclude_z = [2m,2m,6m,6m]; }
    cover sand { preset = k.ice; water_depth = (0.5m,4m); }`);
  assert.deepEqual(painted.summary, bare.summary);
  const tiles = [-1, 0].map((tx) => ({ tx, tz: 0 }));
  const inOrder = tiles.map((t) => regionalTile(painted, t));
  for (const tile of inOrder.reverse()) {
    assert.deepEqual(tile, regionalTile(painted, tile.tile));
    const plain = regionalTile(bare, tile.tile);
    for (const k of ['heights', 'solids', 'terrain', 'media', 'decorations'] as const)
      assert.deepEqual(tile[k], plain[k]);
    for (const k of ['soil', 'soilDepth', 'soilId', 'rock', 'rockId', 'strata'] as const)
      assert.deepEqual(tile.columns[k], plain.columns[k]);
    tile.columns.surface.forEach((id, i) => {
      const x = tile.terrain.minX + (i % 128),
        z = Math.floor(i / 128),
        h = tile.heights[i]!,
        water = tile.media[i]?.[0];
      const inside = x >= -36 && x < 96 && z < 36 && !(x >= -6 && x < 6 && z >= 4 && z < 12);
      const hit = water
        ? water.surface - h >= 2 && water.surface - h < 16
        : inside && h >= 8 && h < 41;
      assert.equal(id !== plain.columns.surface[i], hit);
      if (hit)
        assert.ok(
          painted.surfaces[id]!.id.endsWith(
            water
              ? 'BeachSandSurface'
              : tile.terrain.slope[i]! >= 1
                ? 'DarkBasaltSurface'
                : 'SnowTopSurface',
          ),
        );
    });
  }
  const exact = go(B, [P, A]);
  assert.deepEqual(
    exact.intent?.ats[0]?.position,
    [-16.25, 3, 0],
    JSON.stringify(exact.diagnostics),
  );
  const fj = JSON.stringify(exact.intent);
  assert.equal(go(B.replace('0m;', '-0.5m;'), [P, A]).intent!.terrains[0]!.datum, -1);
  const anchored = B.replace(
    'count = 2; front = p; side = water; support = land;',
    `count = 1; at = (0b, 0b, 0b); }
     place cap { in = z; use = k.unit; count = 1; at = (-6b, 2b, 1b); turn = 3;
       mount = west; owner = h; search = (-1b, 2b); }
     place span { in = z; use = k.unit; count = 1; join = bridge;
       start = h.gate; end = cap.gate; clearance = 2b;`,
  );
  const [cap, base, span] = go(anchored, [P, A]).intent!.places;
  const fixed = { at: [-6, 4, 1], turn: 3, mount: 'west', owner: base!.symbol, search: [-1, 2] };
  const joined = { join: 'bridge', start: 'h.gate', end: 'cap.gate', clearance: 4 };
  assert.partialDeepStrictEqual(cap, fixed);
  assert.partialDeepStrictEqual(span, joined);
  // The same two terrains, declared by a module: B's blocks with their fields moved into exports.
  const blocks = [...B.matchAll(/terrain (g2?) \{([^}]*)\}/g)];
  const shapes = (from: string | RegExp = '', to = '') => {
    const rows = blocks.map(
      ([, name, body]) => `export terrain_source ${name} {${body!.replace(' priority = 1;', '')}}`,
    );
    const head = 'ashfox 1 module s { import "./kit.ashfox" as k;';
    return load('s.ashfox', `${head} ${rows.join(' ')} }`.replace(from, to));
  };
  const modules = blocks.reduce(
    (world, [text, name]) =>
      world.replace(
        text,
        `terrain ${name} { source = s.${name};${name === 'g' ? '' : ' priority = 1;'} }`,
      ),
    B.replace('seed =', 'import "./s.ashfox" as s; seed ='),
  );
  const ground = (src: string, ps: readonly wi.WorldPackModule[]) =>
    JSON.stringify(go(src, ps).intent?.terrains, drop);
  const river = `river brook { axis_x = [-1b, 2b]; axis_z = [0b, 4b];
    levels = [1m, 0m]; width = 1m; depth = 0.75m; outlet = sea; }`;
  const inline = B.replace('terrain g {', '$&' + river);
  const source = shapes('source g {', '$&' + river);
  assert.deepEqual(source.diagnostics, []);
  assert.equal(ground(modules, [P, A, source.pack!.module]), ground(inline, [P, A]));
  for (const levels of ['[1m]', '[0m, 0.01m]'])
    assert.equal(
      go(inline.replace('[1m, 0m]', levels), [P, A]).diagnostics[0]?.code,
      'world.invalid-terrain',
    );
  const snowRule =
    'cover snowRule { preset = k.surface; elevation = (-1.25m, 4m); fade = 1m; patch = 2b; }';
  const withCap = shapes('source g {', 'source g { ' + snowRule).pack!.module;
  const covers = (src: string) => JSON.stringify(go(src, [P, A, withCap]).intent!.covers, drop);
  assert.equal(covers(modules), covers(B.replace('terrain g {', 'terrain g { ' + snowRule)));
  for (const bad of [
    'elevation = (1m,1m);',
    'water_depth = (-1m,1m);',
    'boundary = polygon;',
    'elevation = (0m,2m); water_depth = (0m,1m);',
    'boundary = polygon; boundary_x = [0m,1m,2m]; boundary_z = [0m,0m,0m];',
  ]) {
    const result = go(
      B.replace('terrain g {', 'terrain g { ' + snowRule.replace(/elevation.*}/, bad + ' }')),
      [P, A],
    );
    assert.ok(!result.intent && result.diagnostics[0]?.span);
  }
  assert.equal(
    go(B.replace('terrain g {', 'terrain g { ' + snowRule.replace('k.surface', 'k.none')), [P, A])
      .diagnostics[0]?.code,
    'world.pack-missing-export',
  );
  // The patch period: whole blocks from 1b to 1024b, on the domain only, also from a module.
  const period = (to: string) => go(B.replace('period = 9b', `period = ${to}`), [P, A]);
  for (const to of ['1b', '1024b']) assert.deepEqual(period(to).diagnostics, [], to);
  for (const to of ['0b', '1025b', '2.5b', '9m', '9']) assert.ok(!period(to).intent, to);
  const scoped = 'priority = 1; cover_patch_period = 9b;';
  for (const found of [
    go(B.replace('priority = 1;', scoped), [P, A]),
    go(modules, [P, A, shapes('source g2 {', '$& cover_patch_period = 9b;').pack!.module]),
  ])
    assert.equal(found.diagnostics[0]?.code, 'world.invalid-terrain');
  const S5 = shapes().pack!.module;
  assert.equal(ground(modules, [P, A, S5]), ground(B, [P, A]));
  for (const [world, code, from, to] of [
    [modules.replace('s.g2', 's.none'), 'world.pack-missing-export'],
    [modules.replace('s.g2', 'k.surface'), 'world.wrong-export-kind'],
    [modules.replace('s.g2;', 's.g2; weight = 1;'), 'world.mixed-terrain'],
    [modules.replace('s.g2; priority = 1;', 's.g;'), 'world.terrain-domain'],
    [modules.replace('s.g;', 's.g; priority = 1;'), 'world.terrain-domain'],
    [modules.replace('terrain g2', 'terrain g'), 'world.duplicate-block'],
    [modules, 'world.invalid-terrain', '-8b, 8b, 0b', '-8b, 8b'],
    [modules, 'world.unknown-field', 'boundary =', 'priority = 1; boundary ='],
    [modules, 'world.unknown-field', 'boundary =', 'source = k.surface; boundary ='],
    [modules, 'world.pack-cyclic-export', /source g2 \{[^}]*\}/, 'source g2 = g2;'],
  ] as [string, string, (string | RegExp)?, string?][]) {
    const read = shapes(from, to);
    const found = read.pack ? go(world, [P, A, read.pack.module]).diagnostics : read.diagnostics;
    assert.ok(
      found.some((d) => d.code === code && d.hint),
      code,
    );
  }
  for (const blk of ['world', ...wi.WORLD_BLOCK_KINDS] as const) {
    for (const [n, sp] of Object.entries(fieldsForBlock(blk))) {
      if ((blk === 'place' && (n in fixed || n in joined)) || n === 'source') continue;
      if (blk === 'terrain' && n === 'runoff') {
        const dry = B.replace('altitude = (-5b, 20b); depth = (0b, 10b);', 'runoff = dry;');
        assert.equal(go(dry, [P, A]).intent?.terrains[1]?.runoff, 'dry');
        continue;
      }
      if (blk === 'world' && n === 'water') {
        const own = B.replace('audio = k.audio;', '$& water = a;');
        assert.equal(go(own, [P, A]).intent?.water?.path, 'alt.ashfox');
        continue;
      }
      if (blk === 'terrain' && n === 'water_policy') {
        const own = B.replace('terrain g {', '$& water_policy = declared;');
        assert.equal(go(own, [P, A]).intent?.terrains[0]?.water_policy, 'declared');
        continue;
      }
      if (blk === 'terrain' && n === 'gullies') {
        const ridge = B.replace('falloff = [1, 2]', 'profile = scarp; gullies = [8m, 2m]');
        assert.deepEqual(go(ridge, [P, A]).intent?.terrains[1]?.gullies, [8, 2]);
        continue;
      }
      if (blk === 'terrain' && n === 'profile') {
        const cut = B.replace('4b]; falloff = [1, 2]', '-4b]; profile = canyon');
        assert.equal(go(cut, [P, A]).intent?.terrains[1]?.profile, 'canyon');
        continue;
      }
      const re = new RegExp(`(${blk} [^{]+\\{[^}]*?\\b${n}\\s*=\\s*)([^;]+)(;)`);
      const nx = sp.packRefs
        ? B.replace(new RegExp(`\\b${n} = k\\.`), `${n} = a.`)
        : B.replace(re, `$1${alt(sp, B.match(re)![2]!.trim())}$3`);
      const r = go(nx, [P, A]);
      assert.ok(!r.diagnostics.length && JSON.stringify(r.intent) !== fj, n);
    }
  }
  assert.ok(go(S.replace('seed', 'sead'), [P]).diagnostics.some((d) => d.hint?.includes('seed')));
  const cy = [forward('kit.ashfox', './b.ashfox'), forward('b.ashfox', './kit.ashfox')];
  const header = 'ashfox 1 module ridge { import "./kit.ashfox" as k; export district bank';
  const district = (body: string) => pack('d.ashfox', `${header} { ${body} } }`);
  const instance = 'district west { use = d.bank; origin = (-8b, 1b, 0b); turn = 1; }';
  const entry = S.replace('seed =', 'import "./d.ashfox" as d; seed =');
  const modular = entry.replace('terrain ground {', '$& ' + instance);
  const grove = district(`
    place cap { in = base; use = k.unit; count = 1; at = (1b, 4b, 2b); mount = west; owner = foot; }
    place foot { in = base; use = k.unit; count = 1; at = (0b, 1b, 0b); turn = 3; }
    zone base { on = terrain; scale = small; density = k.bands; }
    at lamp { use = k.light; position = (1b, 0.5b, 2b); facing = south; }`);
  const twice = instance + instance.replace('west', 'east');
  const imports = 'ashfox 1 module pair { import "./d.ashfox" as d;';
  const pair = pack('pair.ashfox', `${imports} export district bank { ${twice} } }`);
  const positioned =
    'zone base { on = terrain; scale = small; density = k.bands; at = (3b, 5b); frame = terrain;';
  for (const size of ['', 'size = (512b, 512b);']) {
    const result = go(modular, [P, district(positioned + size + '}')]);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.intent!.zones.at(-1)!.at, [-3, -3]);
  }
  for (const [turn, at] of [
    [-11, -4],
    [-12, 3],
    [-5, 3],
    [-5, -3],
  ].entries()) {
    const world = modular
      .replace('./d.', './pair.')
      .replace('512m', '511m')
      .replace('turn = 1', 'turn = ' + turn);
    for (const size of ['', 'size = (511b, 512b);']) {
      const zone = go(world, [P, pair, district(positioned + size + '}')]).intent!.zones.at(-1)!;
      assert.deepEqual(zone.at, at);
      assert.deepEqual(zone.size, turn % 2 ? [511, 512] : [512, 511]);
    }
  }
  const nested = modular.replace('./d.ashfox', './pair.ashfox').replace(
    'preview map',
    `place bridge { in = core; use = kit.unit; count = 1; join = bridge;
      start = west.east.foot.gate; end = west.west.cap.gate; } preview map`,
  );
  const combined = go(nested, [P, pair, grove]).intent!;
  assert.deepEqual(combined.ats[0]!.position, [-9, 5, 6]);
  assert.equal(combined.ats[0]!.facing, 'north');
  assert.equal(combined.places[0]!.start, 'west__east__foot.gate');
  assert.equal(combined.places.at(-2)!.owner, combined.places.at(-1)!.symbol);
  assert.deepEqual(go(nested, [grove, pair, P]).intent, combined);
  const broken = district('populate trees { in = missing; use = k.light; count = 1; }');
  const [error] = go(modular, [P, broken]).diagnostics;
  assert.equal(error!.path, 'd.ashfox');
  assert.match(error!.message, /west.*missing/);
  const many = district('populate trees { in = base; use = k.light; count = 60000; }');
  for (const n of [15, 16, 63, 64, 255, 256, 1022, 1023, 1024]) {
    const rows = Array.from(
      { length: n },
      (_, i) =>
        `terrain patch${n - i} { ${
          i % 2 || n > 64
            ? 'source = s.g2;'
            : `preset = k.surface; size = (4m,4m);
      at = (${(i % 8) * 8}m,0m,${Math.floor(i / 8) * 8}m); frame = world;`
        } priority = 1; }`,
    );
    // One file holds about 580 short rows; the limit counts the rows of the whole draft.
    const files = Array.from({ length: Math.ceil(n / 256) }, (_, i) =>
      modules.replace(/terrain g2 [^}]+}/, rows.slice(i * 256, i * 256 + 256).join('\n')),
    );
    const input = files.at(-1)!;
    const drafts = files.map((file) => wi.parseWorldIntent(file, 't.ashfox').draft!);
    const blocks = drafts.flatMap((draft, i) =>
      draft.blocks.filter(({ kind, name }) => !i || (kind === 'terrain' && name !== 'g')),
    );
    const result = wi.resolveWorldIntent({ ...drafts[0]!, blocks }, [P, A, withCap], resolve);
    if (n < 1024) assert.equal(result.intent?.terrains.length, n + 1);
    else {
      const [error] = result.diagnostics;
      assert.equal(error!.code, 'world.invalid-terrain');
      assert.match(error!.message, /"patch1".*total.*1024/);
      assert.equal(error!.span.start.offset, input.indexOf('terrain patch1 {'));
    }
  }
  const bad: [string, string, readonly wi.WorldPackModule[]][] = [
    [modular.replace(instance, instance + instance), 'world.duplicate-block', [P, grove]],
    [modular.replace('turn = 1', 'turn = 4'), 'world.out-of-range', [P, grove]],
    [modular.replace('-8b', '-8.5b'), 'world.non-integer-blocks', [P, grove]],
    [modular.replace(instance, twice), 'world.expansion-budget', [P, many]],
    ...[...BAD, ...PLACED_BAD].map(
      ([x, y, z]) => [S.replace(x, y), z, [P]] as [string, string, wi.WorldPackModule[]],
    ),
    [B.replace('facing = west', 'facing = uphill'), 'world.invalid-enum', [P, A]],
    [B.replace('(16b, 16b)', '(16b, 16m)'), 'world.inconsistent-units', [P, A]],
    [B.replace('frame = zone;', ''), 'world.missing-frame', [P, A]],
    [B.replace('at = (0b, 0b); frame = zone;', 'frame = zone;'), 'world.orphan-frame', [P, A]],
    [B.replace('at = (0b, 0b); frame = zone;', ''), 'world.missing-field', [P, A]],
    [B.replace(/priority = 1;[^}]+}/, '}'), 'world.terrain-domain', [P, A]],
    [B.replace('weight = 0', 'weight = -1'), 'world.out-of-range', [P, A]],
    [B.replace('falloff = [1, 2]', 'profile = canyon'), 'world.invalid-terrain', [P, A]],
    [B.replace('phase = 0b', 'phase = 4b'), 'world.invalid-terrain', [P, A]],
    [B.replace('[1, 2]', '[1]'), 'world.invalid-terrain', [P, A]],
    [B.replace('(0, 50)', '(0, 0)'), 'world.invalid-terrain', [P, A]],
    [
      S.replace(
        'terrain ground {',
        `terrain ground { volume loop { op = subtract; shape = sweep;
      low = (-4b, 0b, -4b); high = (4b, 4b, 4b); start = loop.end; end = loop.start;
      axis_x = [-2b, 2b]; axis_z = [0b, 0b]; width = [1b, 1b]; floor = [1b, 1b]; headroom = [2b, 2b]; }`,
      ),
      'world.invalid-route',
      [P],
    ],
    [S, 'world.pack-cyclic-export', cy],
    [S, 'world.pack-conflicting-export', [P, pack('alt.ashfox', kit('s'))]],
    [flown, 'world.unaligned-ticks', [changed('= 4b', '= 0.3m')]],
  ];
  for (const [src, code, ps] of bad) {
    const ok = go(src, ps).diagnostics.some((d) => d.code === code && d.path && d.span && d.hint);
    assert.ok(ok, code);
  }
};
registerTest(run());
