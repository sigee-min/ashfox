import assert from 'node:assert/strict';
import * as regional from '../../src/compiler/world/regional';
import { registerTest } from '../support/pending';
import { acrossOf, mixLayer } from '../../src/compiler/world/regional/surfaceMix';
import {
  checkTown,
  inputOf,
  tilesOf,
  TOWN,
  room,
  cellsOf,
  read,
  grid,
  files,
  put,
} from '../support/regionalplan';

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
  checkTown(4);
  // What a street and a square carry stands beside them, and a run ends in a post.
  const dressed = TOWN.replace(
    'rank = access; street = k.lane',
    'rank = access; street = k.dressed',
  ).replace('links = [b]; style = k.yard', 'links = [b]; style = k.court');
  const hung = regional.planRegionalWorld(inputOf(1, dressed));
  assert.ok(hung.ok, hung.ok ? '' : hung.error.message);
  const things = tilesOf(hung.plan).flatMap((tile) => tile.objects);
  room(tilesOf(hung.plan));
  const of = (rule: string) => things.filter(({ id }) => id.startsWith(`edge:${rule}:`));
  const [rails, ring] = [of('railing'), of('lamp_row')];
  const posts = rails.filter((thing) => thing.packId.endsWith('post'));
  assert.ok(posts.length > 0 && rails.length > 3 * posts.length, `${posts.length} posts`);
  assert.ok(new Set(rails.map(({ facing }) => `${facing.dx},${facing.dz}`)).size > 1, 'one side');
  for (const { id, packId, origin } of rails) {
    const near = rails.filter(({ origin: at }) => {
      return Math.max(Math.abs(at.x - origin.x), Math.abs(at.z - origin.z)) === 1;
    });
    assert.ok(near.length >= 2 || packId.endsWith('post'), `a run ends in ${id}`);
  }
  assert.ok(ring.length >= 2, `${ring.length} lamps round the square`);
  assert.ok(
    hung.plan.zones.some((zone) => zone.kit.size === 2),
    'the files of what was set',
  );
  const crowd = `populate woodtrees { in = core; use = k.tree; density = 0.2; }
  populate zlowtrees { in = core; use = k.lowtree; density = 0.2; }
  populate cats { in = core; use = k.cats; density = 0.05; }
  populate crowd { in = core; use = k.post; density = 1; }`;
  const core = TOWN.slice(0, TOWN.indexOf('  zone w'));
  const full = regional.planRegionalWorld(inputOf(1, `${core} ${crowd}`));
  assert.ok(full.ok);
  const dense = tilesOf(full.plan);
  room(dense);
  // Things along a street stand on either side of it, looking back at it.
  const lamps = dense.flatMap((t) => t.objects).filter(({ id }) => id.includes('lamps'));
  const beyond = lamps.filter(({ facing }) => facing.dx === 1 || facing.dz === 1);
  assert.ok(beyond.length > 0, 'no lamp stands west or north of its street');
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
  const armedTiles = tilesOf(armed.plan);
  const streets = new Map(armedTiles.flatMap((t) => t.ground).map((c) => [`${c.x},${c.z}`, c.y]));
  let by = 0;
  for (const { id, facing, origin } of armedTiles.flatMap((t) => t.objects)) {
    if (!id.includes('zarms')) continue;
    const [ax = 0, az = 1] = arm[`${facing.dx},${facing.dz}`] ?? [];
    // Too low for a walker on the street at a cell beside the thing.
    const low = (x: number, z: number) =>
      origin.y + 2 - (streets.get(`${origin.x + x},${origin.z + z}`) ?? -Infinity) < 4;
    assert.ok(!low(ax, az) && !low(2 * ax, 2 * az), `the arm of ${id} is over a street`);
    by += Number(low(-ax, -az) || low(az, ax) || low(-az, -ax));
  }
  assert.ok(by > 0, 'nothing with an arm stands by a street');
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
    ['place x { in = core; use = [k.unit, k.hall]; count = 99; }', 'search_exhausted'],
    [
      `plaza c { in = q; size = (5b, 5b); links = [d]; style = k.yard; }
       zone q { on = ground; scale = small; density = k.outer; size = (40b, 40b); }
       plaza d { in = q; size = (5b, 5b); style = k.yard; }`,
      'invalid_input',
    ],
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
