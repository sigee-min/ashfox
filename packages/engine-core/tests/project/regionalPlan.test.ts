import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { CARDINAL_DIRS } from '../../src/compiler/world/access';
import * as regional from '../../src/compiler/world/regional';
import { normalizeTerrain } from '../../src/compiler/world/regions';
import { acrossOf, mixLayer } from '../../src/compiler/world/regional/surfaceMix';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import * as wi from '../../src/project/world/intent';
import { registerTest } from '../support/pending';
import { loadStdLibsCached } from '../support/stdlibs';

const files = new Map<string, { path: string; source: string }>();
const put = (path: string, source: string) => files.set(path, { path, source });
for (const [spec, source] of loadStdLibsCached()) put(virtualLibraryLogicalPath(spec), source);
const showcase = (path: string) =>
  readFileSync(require.resolve(`../../../../docs/showcase/assets/${path}.ashfox`), 'utf8');
// The inn also has a back door, with a step down to the ground.
const back = `facade hall.north { door { at = center; size = (1b, 2b); block = door; hinge = left;
  porch { depth = 1; floor = base; steps = step; } } } facade windows {`;
const inn = showcase('structures/harbor/harbor_inn').replace('facade windows {', back);
put('a/inn.ashfox', inn.replace('hall.east, hall.north]', 'hall.east]'));
// The hall has a cellar; walled is the same hall with a block before its only door.
const cellar = `floor vault { at = -3b; height = 3b;
  room pit { from = (2b, 2b); size = (13b, 9b); kind = storage; } }
  floor ground {`;
const kiln = showcase('structures/kiln_hall').replace('"../module/', '"./');
put('a/kiln.ashfox', kiln.replace('floor ground {', cellar));
const walled = 'set { at = (8b, 1b, 11b); block = highlight; } set {';
// Its only door is one floor up, with nothing to walk from it.
put(
  'a/attic.ashfox',
  `ashfox 1 structure attic { import "std/structure/block/solids" as solids;
  import "std/structure/block/shapes" as shapes; size = (7b, 9b, 7b);
  palette { wall = solids.block_cobblestone;
    door = shapes.block_oak_door(facing = north, half = lower, hinge = left, open = false); }
  floor ground { at = 0b; height = 4b;
    room base { from = (1b, 1b); size = (5b, 5b); wall = wall; floor = wall; ceiling = wall; } }
  floor upper { at = 4b; height = 4b;
    room loft { from = (1b, 1b); size = (5b, 5b); wall = wall; floor = wall; ceiling = wall; }
    facade loft.south { door { at = center; size = (1b, 2b); block = door; hinge = left; } } } }`,
);
put('a/walled.ashfox', kiln.replace('set {', walled));
put('a/quay/quay.ashfox', showcase('module/quay/quay'));
for (const name of ['gull', 'post', 'spare', 'aside', 'pier', 'tree', 'lowtree', 'arm', 'cat'])
  put(`a/${name}.ashfox`, `ashfox 1 model ${name} {}`);
put(
  'a/kit.ashfox',
  `ashfox 1 module kit {
  import "std/structure/block/solids" as solids;
  import "./gull.ashfox" as gull; import "./cat.ashfox" as cat;
  import "std/world/surface/terrain" as ground;
  import "std/core/ambience/presets" as beds;
  export terrain coast { base = 7m; relief = 10m; sea = 4m; top = sward; rock = sward;
    soil_depth = 1m; rock_slope = 0.4; shore_width = 3b;
    landform bay { kind = basin; at = (90m, 0m); radius = 100m; delta = 16m; } }
  export surface sward { layer a { block = ground.GrassTopSurface; weight = 1; }
    decoration { use = post; density = 1; } }
  export surface paving {
    layer cobble { block = solids.block_cobblestone; weight = 6; edge = 1; }
    layer gravel { block = solids.block_gravel; weight = 1; edge = 6; } }
  export structure unit = "./inn.ashfox"; export structure hall = "./kiln.ashfox";
  export structure walled = "./walled.ashfox"; export structure attic = "./attic.ashfox"; export prop pier = "./pier.ashfox";
  export prop post = "./post.ashfox"; export prop spare = "./spare.ashfox";
  export prop tree = "./tree.ashfox"; export prop lowtree = "./lowtree.ashfox";
  export prop arm = "./arm.ashfox";
  export design cats : animal { model = cat; habitat = settlement; herd = 1; dwell = 2; speed = 1; }
  export audio calm {
    rule shore { preset = beds.OceanSurf; near_water = 12m; space = outside; }
    rule hearth { preset = beds.OceanSurf; space = inside; }
    rule shelf { preset = beds.OceanSurf; above = 5m; below = 5m; } }
  export design gulls : animal {
    model = gull; habitat = sea; herd = 3; dwell = 2; speed = 1; flight_clearance = 4b; } }`,
);
const solveStructure = (path: string) =>
  compileDirectoryStructure(files, path, evaluateStructureQuality, []).structure.grid;
const read = (path: string) => files.get(path)?.source;
const load = (path: string) => wi.readWorldPack(read(path)!, path, { read, solveStructure }).pack!;
put('a/more.ashfox', 'ashfox 1 module more { export structure unit = "./kiln.ashfox"; }');
const packs = [load('a/kit.ashfox'), load('a/more.ashfox')];
const modules = packs.map((pack) => pack.module);
const sizes: Record<string, number[]> = { spare: [3, 2, 3, -1], pier: [3, 3, 8, -2] };
const grid = ([w = 1, h = 2, d = 1, originY = 0]: number[]) =>
  ({ size: [w, h, d], originY, voxels: new Uint16Array(w * h * d).fill(1), states: [] }) as never;
// A trunk of one block under a top of five: it stands on one cell and its crown reaches two more,
// with its underside two blocks up, or one block up.
const crowned = (height: number) => {
  const made = grid([5, height, 5]) as unknown as { voxels: Uint16Array };
  for (let at = 0; at < 25 * (height - 1); at += 1) made.voxels[at] = Number(at % 25 === 12);
  return made as never;
};
const trees: Record<string, never> = {
  'a/tree.ashfox': crowned(3),
  'a/lowtree.ashfox': crowned(2),
  // A post with an arm one block up, on one side only.
  'a/arm.ashfox': Object.assign(grid([3, 2, 1]), { voxels: Uint16Array.of(1, 0, 0, 1, 1, 1) }),
};
const cellsOf = ({ minX, minZ, maxX, maxZ }: regional.PlacedObject['footprint'], r = 0) =>
  [...Array(maxX - minX + 1 + 2 * r).keys()].flatMap((x) =>
    [...Array(maxZ - minZ + 1 + 2 * r).keys()].map((z) => [x + minX - r, z + minZ - r] as const),
  );

const inputOf = (seed: number, blocks: string): regional.RegionalInput => {
  const source = `ashfox 1 world w {
  import "./kit.ashfox" as k; import "./more.ashfox" as m; seed = ${seed}; block = 1m;
  terrain ground { preset = k.coast; size = (192m, 192m); }
  zone core { on = ground; scale = medium; density = 0.6; walk_width = 2; walk_surface = k.paving; }
  path main { in = core; rank = local; surface = k.paving; }
  preview gate { at = (0m, 30m, 90m); target = (0m, 8m, 0m); } ${blocks} }`;
  put('a/world.ashfox', source);
  const { draft } = wi.parseWorldIntent(source, 'a/world.ashfox');
  const { intent, diagnostics } = wi.resolveWorldIntent(draft!, modules);
  assert.ok(intent, JSON.stringify(diagnostics));
  return {
    intent,
    packs,
    objectOf: (path: string) => trees[path] ?? grid(sizes[path.slice(2, -7)] ?? []),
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
  zone w { on = ground; scale = small; density = 0.4; size = (56b, 56b); at = (-55b, 40b);
    frame = terrain; }
  plaza a { in = w; size = (5b, 5b); at = (-18b,-8b); frame = zone; links = [b]; surface=k.paving; }
  plaza b { in = w; size = (5b, 5b); at = (18b, 8b); frame = zone; surface = k.paving; }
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
    const line = /lamps|flags/.test(id);
    for (const cell of cellsOf(footprint).map(String)) {
      const stands = ground.get(cell)?.surface;
      assert.ok(!stands || (stands === 'shoulder' && line), `${id}: ${stands}`);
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
  // Headroom: a walker is two blocks high, and no crown is lower than that over its ground.
  for (const { id, footprint, origin } of things.filter((thing) => thing.id.includes('trees'))) {
    const underside = origin.y + (id.includes('lowtrees') ? 2 : 4);
    for (const cell of cellsOf(footprint, 2).map(String)) {
      const open = ground.get(cell);
      assert.ok(!open || underside - open.y >= 4, `${id} hangs low over ${cell}`);
      const inside = things.find((other) => other.id === owner.get(cell) && other.id !== id);
      if (inside) assert.ok(underside - inside.origin.y >= inside.heightTicks, `${inside.id}`);
    }
  }
  const lamps = things.filter((thing) => thing.id.includes('lamps')).map((thing) => thing.origin);
  for (const [at, a] of lamps.entries())
    for (const b of lamps.slice(at + 1))
      assert.ok(Math.abs(a.x - b.x) + Math.abs(a.z - b.z) >= 5, `lamps at ${a.x},${a.z}`);
};

const check = (input: regional.RegionalInput, plan: regional.RegionalPlan): void => {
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
      .filter((house) => house.support !== 'water')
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
  for (const { origin: at, id } of things.filter((thing) => thing.id.includes('buoys'))) {
    const gaps = [...ground.values()].map((c) => Math.abs(c.x - at.x) + Math.abs(c.z - at.z));
    assert.ok(Math.min(...gaps) < 24, id);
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
      assert.equal(regional.GROUND_ROLES[role], ground.has(key) ? 'built' : near, key);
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
};

const point = (at: string) => ({ x: +at.split(',')[0]!, z: +at.split(',')[1]! });
const run = async (): Promise<void> => {
  for (const [streets, asked, want] of [
    ['a local 2 -1,0 1,0', '-1,0 -1,1 1,0 1,1', 'a50 a50 a50 a50'],
    ['a local 3 -1,0 1,0', '-1,-1 -1,0 -1,1 1,-1 1,0 1,1', 'a67 a0 a67 a67 a0 a67'],
    ['a local 4 0,0 2,0', '0,-1 0,0 0,1 0,2 2,-1 2,0 2,1 2,2', 'a75 a25 a25 a75 a75 a25 a25 a75'],
    ['a local 5 -1,0 1,0', '1,-2 1,-1 1,0 1,1 1,2 -1,-2 -1,2', 'a80 a40 a0 a40 a80 a80 a80'],
    ['a local 4 -3,0 0,0 0,3', '2,-1 1,0 0,1 -1,2', 'a75 a25 a25 a75'], // across a turn
    ['a local 3 -3,0 3,0;z central 4 0,-3 0,3', '2,0', 'z75'], // the higher rank decides
  ] as const) {
    const edges = streets.split(';').map((street) => {
      const [pathId = '', rank, width, ...turns] = street.split(' ');
      return { pathId, rank: rank as 'local', width: +width!, centerline: turns.map(point) };
    });
    const on = { surface: 'street' as const, routeIds: edges.map((edge) => edge.pathId) };
    const cells = asked.split(' ').map((c) => ({ ...point(c), ...on }));
    const got = [...acrossOf(cells, edges).values()];
    assert.equal(got.map((c) => `${c.route}${Math.round(c.share * 100)}`).join(' '), want, streets);
  }
  const mix = { id: 'p', patchBlocks: 3, layers: [0, 1, 2].map((edge) => ({ weight: 1, edge })) };
  const at = [mixLayer(5, mix, -7, 5, 0.5), mixLayer(5, mix, -40, -9, 1)];
  assert.deepEqual([...at, mixLayer(5, mix, 13, 21, 0)], [0, 1, 2]);
  const emptyColumn = { ...mix, layers: [1, 0].map((weight) => ({ weight, edge: 0 })) };
  for (let x = -30; x < 30; x += 1) assert.equal(mixLayer(5, emptyColumn, x, 0, 0.5), 0);
  for (const seed of [1, 4]) {
    const input = inputOf(seed, TOWN);
    const result = regional.planRegionalWorld(input);
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    check(input, result.plan);
  }
  const crowd = `populate woodtrees { in = core; use = k.tree; density = 0.2; }
  populate zlowtrees { in = core; use = k.lowtree; density = 0.2; }
  populate cats { in = core; use = k.cats; density = 0.05; }
  populate crowd { in = core; use = k.post; density = 1; }`;
  const core = TOWN.slice(0, TOWN.indexOf('  zone w'));
  const full = regional.planRegionalWorld(inputOf(7, `${core} ${crowd}`));
  assert.ok(full.ok);
  const dense = tilesOf(full.plan);
  room(dense);
  // A crown high enough stays over a street, also across the border of its tile.
  const open = new Set(dense.flatMap((t) => t.ground).map((c) => `${c.x},${c.z}`));
  const tileOf = (x: number, z: number) => `${Math.floor(x / 32)},${Math.floor(z / 32)}`;
  const across = dense
    .flatMap((t) => t.objects)
    .filter(({ id, origin, footprint }) => {
      const reaches = cellsOf(footprint, 2).filter((c) => open.has(String(c)));
      const anchor = tileOf(origin.x, origin.z);
      return id.includes('woodtrees') && reaches.some(([x, z]) => tileOf(x, z) !== anchor);
    });
  assert.ok(across.length > 0, 'no high crown reaches over a street of the next tile');
  // Where the arm of a turned thing points: it is never over a street, though the thing is by one.
  const arm: Record<string, number[]> = { '0,1': [1, 0], '1,0': [0, -1], '0,-1': [-1, 0] };
  const arms = `populate zarms { in = core; use = k.arm; density = 1; }`;
  const armed = regional.planRegionalWorld(inputOf(7, `${core} ${arms}`));
  assert.ok(armed.ok);
  const streets = new Map(
    tilesOf(armed.plan)
      .flatMap((t) => t.ground)
      .map((c) => [`${c.x},${c.z}`, c.y]),
  );
  let by = 0;
  for (const { id, facing, origin } of tilesOf(armed.plan).flatMap((t) => t.objects)) {
    if (!id.includes('zarms')) continue;
    const [ax = 0, az = 1] = arm[`${facing.dx},${facing.dz}`] ?? [];
    // Too low for a walker on the street at a cell beside the thing.
    const low = (x: number, z: number) =>
      origin.y + 2 - (streets.get(`${origin.x + x},${origin.z + z}`) ?? -Infinity) < 4;
    assert.ok(!low(ax, az) && !low(2 * ax, 2 * az), `the arm of ${id} is over a street`);
    by += Number(low(-ax, -az) || low(az, ax) || low(-az, -ax));
  }
  assert.ok(by > 0, 'nothing with an arm stands by a street');
  // The factor on ground plants thins them and nothing else; unstated is 1.
  const planted = (floraDensity?: number) => {
    const result = regional.planRegionalWorld({ ...inputOf(1, TOWN), floraDensity });
    assert.ok(result.ok);
    const tiles = tilesOf(result.plan);
    const plants = tiles.flatMap((tile) => tile.decorations.flatMap((group) => [...group.cells]));
    return { tiles, plants: plants.length, objects: tiles.flatMap((tile) => tile.objects) };
  };
  const [usual, none, half] = [planted(), planted(0), planted(0.5)];
  assert.deepEqual(planted(1).tiles, usual.tiles);
  assert.equal(planted(2).plants, usual.plants, 'a chance is at most 1');
  assert.ok(none.plants === 0 && half.plants > 0 && half.plants < usual.plants);
  assert.deepEqual(none.objects, usual.objects);
  const grown = (density: number) => {
    const asked = `populate trees { in = core; use = k.tree; density = ${density}; }`;
    const result = regional.planRegionalWorld(inputOf(1, asked));
    assert.ok(result.ok);
    return result.plan.zones.flatMap((zone) => zone.objects).length;
  };
  const [thin, thick] = [grown(0.001), grown(0.002)];
  assert.ok(thin > 0 && thick > 1.8 * thin && thick < 2.2 * thin, `${thin} and ${thick} trees`);
  for (const [blocks, code] of [
    ['place x { in = core; use = [k.unit, k.walled]; count = 2; }', 'unreachable-door'],
    ['place x { in = core; use = k.unit; count = 1; support = shore; }', 'unreachable-door'],
    ['place x { in = core; use = k.attic; count = 1; }', 'no-front-port'],
    ['place x { in = core; use = [k.unit, k.hall]; count = 99; }', 'unsatisfied_lot'],
    ['populate x { in = core; use = k.post; count = 99999; }', 'no-room'],
    ['populate x { in = core; use = k.post; count = 9999; support = water; }', 'no-room'],
  ] as const) {
    const result = regional.planRegionalWorld(inputOf(1, blocks));
    assert.ok(!result.ok, blocks);
    assert.equal(result.error.code, `world.${code}`, blocks);
    const marked = read('a/world.ashfox')!.slice(result.error.span.start.offset);
    assert.ok(marked.startsWith(blocks.slice(0, 7)), `${code} marks ${marked.slice(0, 20)}`);
  }
  for (const id of ['3 1', '1 1', '1 5']) {
    const [weight, edge] = id.split(' ').map(Number) as [number, number];
    const first = { weight, edge };
    const even = { id, patchBlocks: 3, layers: [first, { weight: 1, edge: 3 }] };
    for (const across of [0, 1]) {
      const share = across ? edge / (edge + 3) : weight / (weight + 1);
      let hits = 0;
      for (let x = -300; x < 300; x += 1)
        for (let z = -60; z < 60; z += 1) hits += mixLayer(5, even, x, z, across) === 0 ? 1 : 0;
      assert.ok(Math.abs(hits / 72000 - share) < 0.04, `${id} at ${across}: ${hits}`);
    }
  }
  const heard = (blocks: string) => {
    const result = regional.planRegionalWorld(inputOf(1, `audio = k.calm; ${blocks}`));
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    return result.plan.warnings.map((warning) => warning.message);
  };
  const shelf = 'shelf matches no height in w';
  assert.deepEqual(heard(TOWN), [shelf], 'water and houses are there');
  assert.deepEqual(heard(''), ['hearth matches no building in w', shelf]);
  const wide = regional.planRegionalWorld({ ...inputOf(1, ''), objectOf: () => grid([3, 1, 1]) });
  assert.equal(wide.ok || wide.error.code, 'world.decoration-too-large');
  const entry = { ...inputOf(1, TOWN), packages: [], readSource: read };
  const digest = () => regional.collectWorldDependencies(entry).digest;
  const before = digest();
  put('a/aside.ashfox', 'ashfox 1 model aside { }');
  assert.equal(digest(), before, 'an unrelated file changed the digest');
  put('a/world.ashfox', read('a/world.ashfox')!.replace(/}$/, 'preview a { camera = top; } }'));
  assert.equal(digest(), before, 'a preview changed the digest');
  for (const path of ['a/spare.ashfox', 'a/quay/quay.ashfox']) {
    const source = read(path)!;
    put(path, `${source}\n`);
    assert.notEqual(digest(), before, `${path} belongs to the closure`);
    files.delete(path);
    assert.throws(digest, /world\.missing-source|is missing/);
    put(path, source);
  }
};

registerTest(run());
