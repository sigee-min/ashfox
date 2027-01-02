import assert from 'node:assert/strict';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { brickField, fillBox } from '../../src/compiler/structure/bricks';
import { CARDINAL_DIRS } from '../../src/compiler/world/access';
import * as regional from '../../src/compiler/world/regional';
import { normalizeTerrain } from '../../src/compiler/world/regions';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import * as wi from '../../src/project/world/intent';
import { loadStdLibsCached, standardFixture } from '../support/stdlibs';

const st = (shape: string, passable = false, boundary = 'opaque') =>
  Object.freeze({ descriptor: Object.freeze({ shape, passable, boundary }) });
const STATES = Object.freeze([
  st('air', true, 'transmitting'),
  st('full'),
  st('door'),
  st('pane', false, 'transmitting'),
]);
type Side = 'north' | 'south' | 'east' | 'west';
type OpenSpec = readonly ['door' | 'window', string, Side, number, number, number];
const houseGrid = (
  size: [number, number, number],
  originY: number,
  specs: readonly OpenSpec[],
  block?: [number, number, number],
) => {
  const [w, h, d] = size;
  const voxels = brickField(size);
  fillBox(voxels, [1, 0, 1], [w - 2, h - 2, d - 2], 1);
  fillBox(voxels, [0, h - 1, 0], [w - 1, h - 1, d - 1], 1);
  const openings = specs.map(([kind, room, side, x, y, z]) => {
    const to: [number, number, number] = [x, y + (kind === 'door' ? 1 : 0), z];
    fillBox(voxels, [x, y, z], to, kind === 'door' ? 2 : 3);
    if (kind === 'door' && originY < 0) {
      const dx = side === 'east' ? 1 : side === 'west' ? -1 : 0;
      const dz = side === 'south' ? 1 : side === 'north' ? -1 : 0;
      fillBox(voxels, [x + dx, 0, z + dz], [x + dx, -originY - 1, z + dz], 1);
    }
    return Object.freeze({ kind, room, wall: side, side, from: [x, y, z], to });
  });
  if (block) fillBox(voxels, block, block, 1);
  return Object.freeze({
    size: voxels.size,
    originY,
    voxels,
    states: STATES,
    openings: Object.freeze(openings),
    rooms: Object.freeze([]),
    anchors: Object.freeze([]),
  }) as never;
};
// Synthetic grids stand in for compiled showcase houses: inn (2 doors), kiln (cellar), walled, attic.
const SYNTHETIC: Readonly<Record<string, never>> = Object.freeze({
  'a/inn.ashfox': houseGrid([5, 5, 5], 0, [
    ['door', 'hall', 'south', 2, 0, 3],
    ['door', 'hall', 'north', 2, 0, 1],
    ['window', 'hall', 'east', 3, 1, 2],
    ['window', 'hall', 'west', 1, 1, 2],
  ]),
  'a/kiln.ashfox': houseGrid([7, 7, 7], -2, [
    ['door', 'gallery', 'south', 3, 2, 5],
    ['window', 'gallery', 'west', 1, 3, 3],
    ['window', 'gallery', 'east', 5, 3, 3],
    ['window', 'gallery', 'north', 3, 3, 1],
  ]),
  'a/walled.ashfox': houseGrid([5, 5, 5], 0, [['door', 'gallery', 'south', 2, 0, 3]], [2, 0, 4]),
  'a/attic.ashfox': houseGrid([5, 8, 5], 0, [['door', 'loft', 'south', 2, 5, 3]]),
});

/** What a kit states for the density of its zones, its streets and its squares. */
const STREETS = `
  export curve inner { distance = [0b]; cover = [0.6]; between = step; } export curve outer { distance = [0b]; cover = [0.4]; between = step; }
  export street lane { width = 3b; bend = 5b; grade = 0.5; headroom = 2b; setback = (0b, 4b);
    shore_limit = 1b; shore_wish = 4b; turn_cost = 4b; span = 24b; shoulder { width = 1b; surface = paving; } junction = paving; crossing = paving; stair = paving;
    steps { flight = 8b; landing = (3b, 7b); bank = paving; } end { square = yard; size = (7b, 7b); } } export square yard { field = paving; }
  export light beam = "./post.ashfox" { spacing = 12b; separation = 5b; clear = 1b; rise = 1b; plinth = wall; }
  export street lit { width = 3b; bend = 5b; grade = 0.5; headroom = 2b; setback = (0b, 4b); lights = beam;
    shore_limit = 1b; shore_wish = 4b; turn_cost = 4b; span = 24b; shoulder { width = 1b; surface = paving; } junction = paving; crossing = paving; stair = paving;
    steps { flight = 8b; landing = (3b, 7b); bank = paving; } end { square = yard; size = (7b, 7b); } }
  export surface trod { layer on { block = solids.block_cobblestone; weight = 1; }
    layer off { block = solids.block_gravel; weight = 0; edge = 1; } }
  ${['flight', 'wall', 'quayed', 'faced', 'coped']
    .map((n) => `export surface ${n} { layer a { block = solids.block_cobblestone; weight = 1; } }`)
    .join(' ')}
  export edge lamp_row { at = [verge]; side = both; spacing = (4b, 6b); order = even;
    attach = ground; clear = 0b; item post { use = post; weight = 1; } }
  export edge railing { at = [verge]; side = both; density = 1; order = even; attach = ground;
    clear = 0b; post = post; item rail { use = rail; weight = 1; } }
  export edge course { at = [drop]; side = both; density = 1; order = even; attach = wall;
    from = top; reach = (1b, 2b); clear = 0b; item stone { use = stone; weight = 1; } }
  export edge mounted { at = [wall_foot]; side = both; density = 1; order = even; attach = wall;
    from = foot; reach = (1b, 1b); clear = 1b; item stone { use = stone; weight = 1; } }
  export edge draped { at = [wall_foot]; side = both; spacing = (1b, 1b); order = even; attach = wall;
    from = top; reach = (2b, 2b); clear = 1b; item stone { use = stone; weight = 1; } }
  export street dressed { width = 3b; bend = 5b; grade = 0.5; headroom = 3b; setback = (0b, 4b);
    shore_limit = 1b; shore_wish = 4b; turn_cost = 4b; span = 24b; junction = paving;
    crossing = paving; stair = flight; edges = [railing, course, mounted, draped];
    verge { width = 1b; surface = sward; }
    waterfront { surface = quayed; wall = faced; coping = coped; reach = 24b; steps = 2b; }
    steps { flight = 8b; landing = (3b, 7b); bank = wall; } end { square = yard; size = (7b, 7b); } }
  export square crowded { field = paving; center = post; bypass = 4b; }
  export square court { field = paving; center = post; bypass = 1b;
    ring rim { width = 1b; surface = paving; edges = lamp_row; opening = 3b; }
    ring walk { width = 1b; surface = paving; } }`;

const BASE_FILES: ReadonlyMap<string, Readonly<{ path: string; source: string }>> = (() => {
  const map = new Map<string, Readonly<{ path: string; source: string }>>();
  const add = (path: string, source: string) => map.set(path, Object.freeze({ path, source }));
  for (const [spec, source] of loadStdLibsCached()) add(virtualLibraryLogicalPath(spec), source);
  add('a/quay/quay.ashfox', 'ashfox 1 module quay {}');
  add('a/kiln.ashfox', 'ashfox 1 structure kiln { import "./quay/quay.ashfox" as q; }');
  for (const n of ['inn', 'walled', 'attic']) add(`a/${n}.ashfox`, `ashfox 1 structure ${n} {}`);
  for (const name of 'gull post spare aside pier tree lowtree arm cat rail stone'.split(' '))
    add(`a/${name}.ashfox`, `ashfox 1 model ${name} {}`);
  add(
    'a/kit.ashfox',
    `ashfox 1 module kit {
  import "std/structure/block/solids" as solids;
  import "./gull.ashfox" as gull; import "./cat.ashfox" as cat;
  import "std/world/surface/terrain" as ground;
  import "std/core/ambience/presets" as beds;
  export terrain coast { base = 7m; relief = 10m; sea = 4m; top = sward; rock = sward;
    soil_depth = 1m; rock_slope = 0.4; shore_width = 3b;
    landform bay { kind = basin; at = (90m, 0m); radius = 100m; delta = 16m; } }
  export terrain flat { base = 6m; relief = 0m; sea = 1m; top = sward; rock = sward; soil_depth = 1m; rock_slope = 0.4; shore_width = 3b; }
  export terrain cove { base = 7m; relief = 0m; sea = 5m; top = sward; rock = sward; soil_depth = 1m; rock_slope = 0.4; shore_width = 3b;
    landform bay { kind = basin; at = (14m, 0m); radius = 8m; delta = 6m; retain_water = false; } }
  export terrain strait { base = 7m; relief = 1m; sea = 1m; top = sward;
    ${[-32, -24, -16, -8, 0, 8, 16, 24, 32]
      .map((z, i) => `landform l${i} { kind = basin; at = (0m, ${z}m); radius = 10m; delta = 1m; }`)
      .join(' ')} }
  export terrain slope { base = 6m; relief = 0m; sea = 1m; top = sward; rock = sward; soil_depth = 1m; rock_slope = 0.4; shore_width = 3b;
    landform hill { kind = ridge; at = (14m, 14m); radius = 24m; delta = 6m; } }
  export surface sward { layer a { block = ground.GrassTopSurface; weight = 1; }
    decoration { use = post; density = 1; } }
  export surface paving {
    layer cobble { block = solids.block_cobblestone; weight = 6; edge = 1; }
    layer gravel { block = solids.block_gravel; weight = 1; edge = 6; } } ${STREETS}
  export structure unit = "./inn.ashfox" { plinth = 2b; foundation = paving; vines = []; }
  export structure hall = "./kiln.ashfox" { plinth = 2b; foundation = paving; vines = []; }
  export structure walled = "./walled.ashfox" { plinth = 2b; foundation = paving; vines = []; }
  export structure attic = "./attic.ashfox" { plinth = 2b; foundation = paving; vines = []; }
  export prop pier = "./pier.ashfox";
  export prop post = "./post.ashfox"; export prop spare = "./spare.ashfox";
  export prop tree = "./tree.ashfox"; export prop lowtree = "./lowtree.ashfox";
  export prop arm = "./arm.ashfox"; export prop rail = "./rail.ashfox";
  export prop stone = "./stone.ashfox";
  export design cats : animal { model = cat; dwell = 2; speed = 1; }
  export audio calm {
    rule shore { preset = beds.OceanSurf; near_water = 12m; space = outside; }
    rule hearth { preset = beds.OceanSurf; space = inside; }
    rule shelf { preset = beds.OceanSurf; above = 5m; below = 5m; } }
  export design gulls : animal {
    model = gull; speed = 1; flight_clearance = 4b; } }`,
  );
  add(
    'a/deck.ashfox',
    `ashfox 1 structure deck { import "std/structure/block/solids" as s;
    size = (3b,2b,1b); palette { p = s.block_oak_planks; }
    box { from = (0b,0b,0b); to = (2b,0b,0b); block = p; } }`,
  );
  for (const [name, face, normal] of [
    ['hall', 'hall.south', 'south'],
    ['court', 'court.north', 'south'],
    ['reversed', 'court.north', 'north'],
  ])
    add(
      `a/${name}.ashfox`,
      `ashfox 1 structure ${name} { import "std/structure/block/solids" as s;
      import "std/structure/block/shapes" as shapes; size = (9b,6b,12b);
      palette { p = s.block_oak_planks; door = shapes.block_oak_door(facing = south, half = lower, hinge = left, open = false); }
      floor ground { at = 0b; height = 5b;
        room hall { from = (2b,4b); size = (5b,4b); kind = hall; wall = p; floor = p; ceiling = p; interior { dna { arch = rustic; } } }
        room court { from = (1b,7b); size = (7b,5b); kind = courtyard; floor = p; }
        facade ${face} { door { at = center; size = (3b,2b); block = door; hinge = left; } } }
      anchor gate : std.entry { at = (4b,1b,7b); normal = ${normal}; } }`,
    );
  const moreBase = `import "std/structure/block/solids" as solids;
  export surface rubble { layer a { block = solids.block_cobblestone; weight = 1; } }
  export structure unit = "./kiln.ashfox" { plinth = 2b; foundation = rubble; vines = []; }`;
  add('a/more.ashfox', `ashfox 1 module more { ${moreBase} }`);
  add(
    'a/more_interiors.ashfox',
    `ashfox 1 module more { ${moreBase} ${['hall', 'court', 'reversed', 'deck']
      .map((n) => `export structure ${n} = "./${n}.ashfox" { plinth = 0b; vines = []; }`)
      .join(' ')} }`,
  );
  return map;
})();

const BASE = standardFixture(BASE_FILES);
const compileFrom = (
  files: ReadonlyMap<string, { path: string; source: string }>,
  packages: ReturnType<typeof standardFixture>['packages'],
  path: string,
) => compileDirectoryStructure(files, path, evaluateStructureQuality, packages).structure.grid;
const loadPack = (path: string) => {
  const res = wi.readWorldPack(BASE.read(path)!, path, {
    read: BASE.read,
    resolve: BASE.resolve,
    solveStructure: (p) => SYNTHETIC[p] ?? compileFrom(BASE_FILES, BASE.packages, p),
  });
  assert.ok(res.pack, `${path}: ${JSON.stringify(res.diagnostics)}`);
  return Object.freeze(res.pack);
};
const PLAN_PACKS = Object.freeze([loadPack('a/kit.ashfox'), loadPack('a/more.ashfox')]);
const PLAN_MODULES = Object.freeze(PLAN_PACKS.map((pack) => pack.module));
let cachedInteriorPacks: readonly (typeof PLAN_PACKS)[number][] | null = null;
const interiorPacks = () =>
  (cachedInteriorPacks ??= Object.freeze([PLAN_PACKS[0], loadPack('a/more_interiors.ashfox')]));

const sizes: Readonly<Record<string, readonly number[]>> = Object.freeze({
  spare: [3, 2, 3, -1],
  pier: [3, 3, 8, -2],
  stone: [1, 1, 1],
});
const grid = ([w = 1, h = 2, d = 1, originY = 0]: readonly number[], stem?: number) => {
  const voxels = brickField([w, h, d]);
  fillBox(voxels, [0, stem === undefined ? 0 : h - 1, 0], [w - 1, h - 1, d - 1], 1);
  if (stem !== undefined) fillBox(voxels, [stem, 0, stem], [stem, h - 1, stem], 1);
  return Object.freeze({ size: voxels.size, originY, voxels, states: [] }) as never;
};
const trees: Readonly<Record<string, never>> = Object.freeze({
  'a/tree.ashfox': grid([5, 3, 5], 2),
  'a/lowtree.ashfox': grid([5, 2, 5], 2),
  // A post with an arm one block up, on one side only.
  'a/arm.ashfox': grid([3, 2, 1], 0),
});
const objectOf = (path: string) => trees[path] ?? grid(sizes[path.slice(2, -7)] ?? []);
const cellsOf = ({ minX, minZ, maxX, maxZ }: regional.PlacedObject['footprint'], r = 0) =>
  [...Array(maxX - minX + 1 + 2 * r).keys()].flatMap((x) =>
    [...Array(maxZ - minZ + 1 + 2 * r).keys()].map((z) => [x + minX - r, z + minZ - r] as const),
  );

const inputOf = (
  seed: number,
  blocks: string,
  opts: { main?: string; preset?: string; size?: number; interiors?: boolean; bare?: boolean } = {},
): regional.RegionalInput & { readonly source: string } => {
  const { main = 'k.lane', preset = 'coast', size = 192, interiors = false, bare = false } = opts;
  const packs = interiors ? interiorPacks() : PLAN_PACKS;
  const modules = interiors ? packs.map((p) => p.module) : PLAN_MODULES;
  const core = bare
    ? ''
    : `zone core { on = ground; scale = medium; density = k.inner; loops = 0; walk_width = 2; walk_surface = k.paving; }
  path main { in = core; rank = local; street = ${main}; surface = k.paving; }`;
  const source = `ashfox 1 world w {
  import "./kit.ashfox" as k; import "${interiors ? './more_interiors.ashfox' : './more.ashfox'}" as m; seed = ${seed}; block = 1m;
  terrain ground { preset = k.${preset}; size = (${size}m, ${size}m); }
  ${core}
  preview gate { at = (0m, 30m, 90m); target = (0m, 8m, 0m); } ${blocks} }`;
  const { draft } = wi.parseWorldIntent(source, 'a/world.ashfox');
  const { intent, diagnostics } = wi.resolveWorldIntent(draft!, modules, BASE.resolve);
  assert.ok(intent, JSON.stringify(diagnostics));
  return Object.freeze({ intent, packs, objectOf, source });
};

/** Fresh mutable virtual workspace cloned from the immutable fixture template. */
export const createWorkspace = () => {
  const files = new Map(BASE_FILES);
  const put = (path: string, source: string) => files.set(path, { path, source });
  const { packages, read, resolve } = standardFixture(files);
  return {
    files,
    put,
    read,
    resolve,
    packages,
    compile: (p: string) => compileFrom(files, packages, p),
  };
};

const TOWN = `place homes { in = core; use = [k.unit, k.hall]; count = 5; front = main; }
  place wharf { in = core; use = [k.unit, m.unit]; count = 1; support = shore; }
  place other { in = core; use = m.unit; count = 1; }
  populate lamps { along = main; use = k.post; spacing = 10b; }
  populate buoys { in = core; use = k.spare; count = 4; support = water; }
  populate birds { in = core; use = k.gulls; count = 7; }
  populate flags { along = main; use = k.post; count = 3; }
  populate piers { in = core; use = k.pier; count = 2; support = shore; }
  populate trees { in = core; use = k.tree; count = 9; }
  zone w { on = ground; scale = small; density = k.outer; size = (56b, 56b); at = (-55b, 40b);
    frame = terrain; loops = 0; civic = a; }
  plaza a { in = w; size = (5b, 5b); at = (-18b,-8b); frame = zone; links = [b]; style = k.yard; }
  path trail { in = w; rank = access; street = k.lane; surface = k.paving; from = a; to = b; }
  plaza b { in = w; size = (5b, 5b); at = (18b, 8b); frame = zone; tolerance = 12b; style = k.yard; }
  populate w_lowtrees { in = w; use = k.lowtree; density = 0.2; }`;

/** Every tile of the domain, row by row. */
const tilesOf = (plan: regional.RegionalPlan): regional.RegionalTile[] => {
  const { minTx, minTz, maxTx, maxTz } = normalizeTerrain(plan.terrain);
  return Array.from({ length: (maxTx - minTx) * (maxTz - minTz) }, (_, i) => {
    const tile = { tx: minTx + (i % (maxTx - minTx)), tz: minTz + Math.floor(i / (maxTx - minTx)) };
    return regional.regionalTile(plan, tile);
  });
};

/** Nothing stands where people pass or look out of a door, no crown is over them, gaps hold. */
const room = (tiles: readonly regional.RegionalTile[]): void => {
  const houses = tiles.flatMap((tile) => tile.structures);
  const things = tiles.flatMap((tile) => tile.objects);
  const ground = new Map(tiles.flatMap((t) => t.ground).map((c) => [`${c.x},${c.z}`, c]));
  const doorways = new Set(
    houses
      .flatMap((house) => house.doors)
      .flatMap(({ threshold: { x, z }, outward: { dx, dz }, width }) =>
        [1, 2, 3].flatMap((step) =>
          [...Array(width).keys()].map(
            (n) => `${x + dx * step - dz * n},${z + dz * step + dx * n}`,
          ),
        ),
      ),
  );
  const built = new Set(houses.flatMap(({ footprint }) => cellsOf(footprint).map(String)));
  const hedges = new Set(
    houses.flatMap(({ lot }) =>
      cellsOf(lot)
        .filter(([x, z]) => x === lot.minX || x === lot.maxX || z === lot.minZ || z === lot.maxZ)
        .map(String),
    ),
  );
  const owner = new Map(
    things.flatMap(({ id, footprint }) => cellsOf(footprint).map((c) => [String(c), id] as const)),
  );
  for (const { id, kind, footprint } of things) {
    if (kind === 'actor') continue;
    const line = /lamps|flags|edge:/.test(id);
    for (const cell of cellsOf(footprint).map(String)) {
      const stands = ground.get(cell)?.surface;
      // A ring of a square carries its things on the square itself.
      const rung = stands === 'plaza' && id.startsWith('edge:');
      const verged = (stands === 'shoulder' || stands === 'verge') && line;
      assert.ok(!stands || rung || verged, `${id}: ${stands}`);
      assert.ok(!doorways.has(cell), `${id} stands in a doorway`);
      assert.ok(line || !hedges.has(cell), `${id} stands on a hedge line`);
    }
    for (const cell of cellsOf(footprint, id.includes('trees') ? 2 : 0).map(String)) {
      const under = built.has(cell) || doorways.has(cell) || ground.get(cell)?.surface === 'walk';
      assert.ok(!under, `the crown of ${id} is over ${cell}`);
      assert.ok(!owner.get(cell)?.includes('lamps') || line, `the crown of ${id} is on a lamp`);
    }
    // What a zone places keeps a free cell around it; a line keeps at least half its spacing.
    for (const cell of line ? [] : cellsOf(footprint, 1))
      assert.equal(owner.get(String(cell)) ?? id, id, `${id} touches at ${cell}`);
  }
  const byId = new Map([...things].reverse().map((thing) => [thing.id, thing]));
  // Headroom: a walker is two blocks high, and no crown is lower than that over its ground.
  for (const { id, footprint, origin } of things.filter((thing) => thing.id.includes('trees'))) {
    const underside = origin.y + (id.includes('lowtrees') ? 2 : 4);
    for (const cell of cellsOf(footprint, 2).map(String)) {
      const open = ground.get(cell);
      assert.ok(!open || underside - open.y >= 4, `${id} hangs low over ${cell}`);
      const occupant = owner.get(cell);
      const inside = occupant !== undefined && occupant !== id && byId.get(occupant);
      if (inside) assert.ok(underside - inside.origin.y >= inside.heightTicks, `${inside.id}`);
    }
  }
  const lamps = things.filter((thing) => thing.id.includes('lamps')).map((thing) => thing.origin);
  for (const [at, a] of lamps.entries())
    for (const b of lamps.slice(at + 1))
      assert.ok(Math.abs(a.x - b.x) + Math.abs(a.z - b.z) >= 5, `lamps at ${a.x},${a.z}`);
};

export const checkTown = (seed: number) => {
  const input = inputOf(seed, TOWN);
  const result = regional.planRegionalWorld(input);
  assert.ok(result.ok, result.ok ? '' : result.error.message);
  const { plan } = result;
  const tiles = tilesOf(plan);
  const copy = structuredClone(plan);
  const other = [...tiles].reverse().map(({ tile }) => regional.regionalTile(copy, tile));
  assert.deepEqual(other.reverse(), tiles, 'a tile differs alone, in another order or in a copy');
  const houses = tiles.flatMap((tile) => tile.structures).sort((a, b) => a.ordinal - b.ordinal);
  const things = tiles.flatMap((tile) => tile.objects);
  const ground = new Map(tiles.flatMap((t) => t.ground).map((c) => [`${c.x},${c.z}`, c]));
  assert.equal(ground.size, plan.zones.flatMap((zone) => zone.ground).length);
  assert.ok([...ground.values()].some((cell) => cell.paving === 'kit.paving' && cell.material));
  assert.ok([...ground.values()].every((c) => c.paving || !/street|walk/.test(c.surface)));
  assert.equal(new Set(houses.map(({ id }) => id)).size, houses.length);
  for (const block of input.intent.places) {
    const own = houses.filter((house) => house.blockSymbol === block.symbol);
    // The wharf's first house has a back door that faces water on every shore lot.
    const use = block.name === 'wharf' ? block.use.slice(1) : block.use;
    const wanted = Array.from({ length: block.count }, (_, i) => use[i % use.length]!);
    assert.equal(own.map((h) => h.packId).join(), wanted.map((w) => w.id).join(), block.name);
  }
  const taken = new Set<string>();
  for (const { id, footprint } of [...houses, ...things])
    for (const cell of cellsOf(footprint).map(String)) {
      assert.ok(!taken.has(cell), `${id} overlaps`);
      taken.add(cell);
    }
  const porches = houses.flatMap(({ footprint, origin }) =>
    cellsOf(footprint).flatMap((at) => (ground.has(String(at)) ? [[at, origin.y] as const] : [])),
  );
  assert.ok(porches.length > 0, 'no path goes on under the eaves to a doorway');
  for (const [at, floor] of porches) assert.equal(ground.get(String(at))!.y, floor, String(at));
  // A lot reserves its place and changes no ground: under a house it is filled to the floor,
  // beside the walls it is only cut back.
  const under = new Set(houses.flatMap(({ footprint }) => cellsOf(footprint).map(String)));
  const floors = new Map(
    houses
      .filter(
        (house) =>
          input.intent.places.find((p) => p.symbol === house.blockSymbol)!.support !== 'water',
      )
      .flatMap((h) => cellsOf(h.footprint, 1).map((at) => [String(at), h.origin.y] as const)),
  );
  const landings = new Set(houses.flatMap((h) => cellsOf(h.footprint, 2).map(String)));
  // The zone states walks two cells wide: each walk cell lies in such a square of ground.
  for (const { x, z, surface } of ground.values())
    if (surface === 'walk' && !under.has(String([x, z])))
      assert.ok(
        cellsOf({ minX: x - 1, minZ: z - 1, maxX: x, maxZ: z }).some(([i, j]) =>
          cellsOf({ minX: i, minZ: j, maxX: i + 1, maxZ: j + 1 }).every((c) =>
            ground.has(String(c)),
          ),
        ),
        `the walk is one cell wide at ${x},${z}`,
      );
  let filled = 0;
  let cut = 0;
  const drawn = new Map<string, number>();
  for (const { terrain: t, heights } of tiles)
    heights.forEach((y, at) => {
      const key = String([t.minX + (at % t.tileBlocks), t.minZ + Math.floor(at / t.tileBlocks)]);
      drawn.set(key, y);
      const land = t.heights[at]!;
      // A walk lies in the ground; only on its landing, as deep as it is wide, is it fitted.
      if (ground.get(key)?.surface === 'walk' && !landings.has(key))
        assert.ok(Math.abs(y - land) <= 1, `the walk leaves the ground at ${key}: ${land} to ${y}`);
      if (ground.has(key) || t.waterKind[at]) return;
      const floor = floors.get(key);
      if (floor === undefined) return assert.equal(y, land, `the land changed at ${key}`);
      const kept = under.has(key) ? y <= floor : y === land || (y === floor && land > floor);
      assert.ok(kept, `the contact at ${key}: ${land} to ${y} beside floor ${floor}`);
      cut += Number(y < land);
      filled += Number(y > land);
    });
  assert.ok(filled > 0 && cut > 0, 'no house was held or cut on a slope');
  // What stands on land has the ground of its tile at its foot, under every cell.
  for (const { id, origin, footprint, waterline } of things)
    for (const cell of waterline ? [] : cellsOf(footprint).map(String))
      assert.equal(drawn.get(cell), origin.y, `${id} does not stand on the ground at ${cell}`);
  for (const { id, packId, doors } of houses)
    assert.equal(doors.length, packId === 'kit.unit' ? 2 : 1, `the entrances of ${id}`);
  for (const { id, door } of houses.flatMap((h) => h.doors.map((door) => ({ ...h, door })))) {
    const open = [door.threshold];
    const seen = new Set<string>();
    let street = false;
    for (let cell = open.pop(); cell && !street; cell = open.pop()) {
      for (const { dx, dz } of CARDINAL_DIRS) {
        const next = ground.get(`${cell.x + dx},${cell.z + dz}`);
        if (!next || seen.has(`${next.x},${next.z}`) || Math.abs(next.y - cell.y) > 2) continue;
        seen.add(`${next.x},${next.z}`);
        street ||= next.surface !== 'walk' && next.surface !== 'shoulder';
        open.push(next);
      }
    }
    assert.ok(street, `the door of ${id} reaches no street`);
  }
  const { bounds: sweep, ...flock } = tiles.flatMap((tile) => tile.flights)[0]!;
  for (const { footprint, topTick, id } of houses) {
    const under = footprint.minX <= sweep.maxX && footprint.maxX >= sweep.minX;
    const over = under && footprint.minZ <= sweep.maxZ && footprint.maxZ >= sweep.minZ;
    if (over) assert.ok(flock.altitude - flock.extent.down - topTick >= flock.clearance, id);
  }
  assert.equal(flock.count, 7);
  const home = plan.zones.find((zone) => zone.id.endsWith('zone:core'))!.bounds;
  for (const { origin: at, id } of things.filter((thing) => thing.id.includes('buoys'))) {
    const held = at.x >= home.minX && at.x <= home.maxX && at.z >= home.minZ && at.z <= home.maxZ;
    assert.ok(held, id);
  }
  assert.equal(things.length, plan.zones.flatMap((zone) => zone.objects).length);
  assert.equal(things.filter((thing) => thing.id.includes('flags')).length, 3);
  for (const { symbol, use } of input.intent.populates)
    for (const thing of things.filter((thing) => thing.blockSymbol === symbol))
      assert.equal(thing.packId, use.id, thing.id);
  room(tiles);
  const wet = new Set<string>();
  for (const { terrain: t, columns, decorations } of tiles) {
    const small = new Set(decorations.flatMap((group) => [...group.cells]));
    columns.role.forEach((role, at) => {
      const key = String([t.minX + (at % t.tileBlocks), t.minZ + Math.floor(at / t.tileBlocks)]);
      if (t.waterKind[at]) wet.add(key);
      let near = t.waterKind[at] ? 'bed' : 'shore';
      if (t.waterDistance[at]! > 3) near = t.slope[at]! >= 0.8 ? 'rock' : 'top';
      // A deck stands over its column, which stays as it was.
      const built = ground.has(key) && ground.get(key)!.surface !== 'bridge';
      assert.equal(regional.GROUND_ROLES[role], built ? 'built' : near, key);
      const free = !taken.has(key) && !ground.has(key) && !t.waterKind[at];
      if (!under.has(key)) assert.equal(small.has(at), free, key);
    });
  }
  for (const { id, footprint, facing } of things.filter((thing) => thing.waterline)) {
    const own = new Set(cellsOf(footprint).map(String));
    for (const [x, z] of cellsOf(footprint, id.includes('pier') ? 0 : 1)) {
      const back = String([x - facing.dx, z - facing.dz]);
      const joined = own.has(back) || !wet.has(`${x},${z}`) || !wet.has(back);
      assert.ok(id.includes('pier') ? joined : wet.has(`${x},${z}`), `${id} at ${x},${z}`);
    }
  }
  return tiles;
};
export { inputOf, tilesOf, TOWN, room, cellsOf, grid };
