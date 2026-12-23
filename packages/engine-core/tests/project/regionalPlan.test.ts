import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { CARDINAL_DIRS } from '../../src/compiler/world/access';
import * as regional from '../../src/compiler/world/regional';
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
put('a/inn.ashfox', showcase('structures/harbor/harbor_inn'));
// The hall has a cellar; walled is the same hall with a block before its only door.
const cellar = `floor vault { at = -3b; height = 3b;
  room pit { from = (2b, 2b); size = (13b, 9b); kind = storage; } }
  floor ground {`;
const kiln = showcase('structures/kiln_hall').replace('"../module/', '"./');
put('a/kiln.ashfox', kiln.replace('floor ground {', cellar));
const walled = 'set { at = (8b, 1b, 11b); block = highlight; } set {';
put('a/walled.ashfox', kiln.replace('set {', walled));
put('a/quay/quay.ashfox', showcase('module/quay/quay'));
for (const name of ['gull', 'post', 'spare', 'aside'])
  put(`a/${name}.ashfox`, `ashfox 1 model ${name} {}`);
put(
  'a/kit.ashfox',
  `ashfox 1 module kit {
  import "std/structure/block/solids" as solids;
  import "./gull.ashfox" as gull;
  import "std/world/surface/terrain" as ground;
  export terrain coast { base = 7m; relief = 10m; sea = 4m; top = ground.GrassTopSurface;
    landform bay { kind = basin; at = (90m, 0m); radius = 100m; delta = 16m; } }
  export surface paving {
    layer cobble { block = solids.block_cobblestone; weight = 6; edge = 1; }
    layer gravel { block = solids.block_gravel; weight = 1; edge = 6; } }
  export structure unit = "./inn.ashfox"; export structure hall = "./kiln.ashfox";
  export structure walled = "./walled.ashfox";
  export prop post = "./post.ashfox"; export prop spare = "./spare.ashfox";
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
const post = { size: [1, 2, 1], originY: 0, voxels: new Uint16Array([1, 1]), states: [] };

const inputOf = (seed: number, blocks: string): regional.RegionalInput => {
  const source = `ashfox 1 world w {
  import "./kit.ashfox" as k; import "./more.ashfox" as m; seed = ${seed}; block = 1m;
  terrain ground { preset = k.coast; size = (192m, 192m); }
  zone core { on = ground; scale = medium; density = 0.6; }
  path main { in = core; rank = local; surface = k.paving; } ${blocks} }`;
  put('a/world.ashfox', source);
  const { draft } = wi.parseWorldIntent(source, 'a/world.ashfox');
  const { intent, diagnostics } = wi.resolveWorldIntent(draft!, modules);
  assert.ok(intent, JSON.stringify(diagnostics));
  return { intent, packs, objectOf: () => post as unknown as regional.ObjectSource };
};

const TOWN = `place homes { in = core; use = [k.unit, k.hall]; count = 5; front = main; }
  place wharf { in = core; use = k.unit; count = 1; support = shore; }
  place other { in = core; use = m.unit; count = 1; }
  populate lamps { along = main; use = k.post; spacing = 10b; }
  populate buoys { in = core; use = k.post; count = 4; support = water; }
  populate birds { in = core; use = k.gulls; count = 7; }`;

const check = (input: regional.RegionalInput, plan: regional.RegionalPlan): void => {
  const tiles = [...regional.iterateRegionalTiles(plan)];
  const copy = structuredClone(plan);
  const other = [...tiles].reverse().map(({ tile }) => regional.regionalTile(copy, tile));
  assert.deepEqual(other.reverse(), tiles, 'a tile differs alone, in another order or in a copy');
  const houses = tiles.flatMap((tile) => tile.structures).sort((a, b) => a.ordinal - b.ordinal);
  const things = tiles.flatMap((tile) => tile.objects);
  const ground = new Map(tiles.flatMap((t) => t.ground).map((c) => [`${c.x},${c.z}`, c]));
  assert.equal(ground.size, plan.zones.flatMap((zone) => zone.ground).length);
  assert.ok([...ground.values()].some((cell) => cell.paving === 'kit.paving' && cell.material));
  assert.equal(new Set(houses.map(({ id }) => id)).size, houses.length);
  for (const block of input.intent.places) {
    const own = houses.filter((house) => house.blockSymbol === block.symbol);
    const wanted = Array.from({ length: block.count }, (_, i) => block.use[i % block.use.length]!);
    assert.equal(own.map((h) => h.packId).join(), wanted.map((w) => w.id).join(), block.name);
  }
  const taken = new Set<string>();
  for (const { id, footprint } of [...houses, ...things]) {
    for (let x = footprint.minX; x <= footprint.maxX; x += 1)
      for (let z = footprint.minZ; z <= footprint.maxZ; z += 1) {
        assert.ok(!taken.has(`${x},${z}`), `${id} overlaps`);
        taken.add(`${x},${z}`);
      }
  }
  for (const { id, door } of houses) {
    const open = [door!.threshold];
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
    const stop = new AbortController();
    const tiles = regional.iterateRegionalTiles(result.plan, { signal: stop.signal });
    assert.ok(!tiles.next().done);
    stop.abort();
    assert.throws(() => tiles.next());
  }
  for (const [blocks, code] of [
    ['place x { in = core; use = [k.unit, k.walled]; count = 2; }', 'no-front-port'],
    ['place x { in = core; use = [k.unit, k.hall]; count = 99; }', 'unsatisfied_lot'],
    ['populate x { in = core; use = k.post; count = 99999; }', 'no-room'],
    ['populate x { in = core; use = k.post; count = 9999; support = water; }', 'no-room'],
  ] as const) {
    const result = regional.planRegionalWorld(inputOf(1, blocks));
    assert.equal(result.ok ? 'ok' : result.error.code, `world.${code}`, blocks);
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
  const entry = { ...inputOf(1, TOWN), packages: [], readSource: read };
  const digest = () => regional.collectWorldDependencies(entry).digest;
  const before = digest();
  put('a/aside.ashfox', 'ashfox 1 model aside { }');
  assert.equal(digest(), before, 'an unrelated file changed the digest');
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
