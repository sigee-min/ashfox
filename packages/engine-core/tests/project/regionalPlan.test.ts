import assert from 'node:assert/strict';
import * as regional from '../../src/compiler/world/regional';
import { registerTest } from '../support/pending';
import { mixLayer } from '../../src/compiler/world/regional/surfaceMix';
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

const run = async (): Promise<void> => {
  const mix = { id: 'p', patchBlocks: 3, layers: [0, 1, 2].map((edge) => ({ weight: 1, edge })) };
  const at = [mixLayer(5, mix, -7, 5, 0.5), mixLayer(5, mix, -40, -9, 1)];
  assert.deepEqual([...at, mixLayer(5, mix, 13, 21, 0)], [0, 1, 2]);
  const emptyColumn = { ...mix, layers: [1, 0].map((weight) => ({ weight, edge: 0 })) };
  for (let x = -30; x < 30; x += 1) assert.equal(mixLayer(5, emptyColumn, x, 0, 0.5), 0);
  checkTown(4);
  // A way that has to cross water needs the pier its path permits; the deck shows that surface.
  const split = `zone w { on = ground; scale = small; density = k.outer; size = (56b, 56b);
    at = (0b, 0b); frame = terrain; loops = 0; civic = a; }
    plaza a { in = w; size = (5b, 5b); at = (-18b, 0b); frame = zone; links = [b]; style = k.yard; }
    plaza b { in = w; size = (5b, 5b); at = (18b, 0b); frame = zone; tolerance = 12b; style = k.yard; }
    path trail { in = w; rank = access; street = k.lane; surface = k.paving; from = a; to = b; PIER }`;
  const cross = (pier: string) =>
    regional.planRegionalWorld(inputOf(1, split.replace('PIER', pier), 'k.lane', 'strait'));
  const barred = cross('');
  assert.ok(!barred.ok && barred.error.message.includes('no_legal_route'), 'crossed without one');
  const piered = cross('pier = k.coped;');
  assert.ok(piered.ok);
  const laidOver = tilesOf(piered.plan).flatMap((tile) => tile.ground);
  const deck = laidOver.filter((cell) => cell.surface === 'bridge');
  assert.ok(deck.length > 0 && deck.every((cell) => cell.paving?.endsWith('coped')), 'no deck');
  // What a street and a square carry stands beside them, and a run ends in a post.
  const dressed = TOWN.replace(
    'rank = access; street = k.lane; surface = k.paving',
    'rank = access; street = k.dressed; surface = k.trod',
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
  // One thing stands in the middle with its bypass free; a square without that room is refused.
  const [middle, ...more] = of('center');
  assert.ok(middle && more.length === 0, 'one thing in the middle');
  const off = ({ origin: { x, z } }: (typeof things)[number]) =>
    Math.max(Math.abs(x - middle.origin.x), Math.abs(z - middle.origin.z));
  assert.ok(
    things.every((thing) => thing === middle || off(thing) > 1),
    'the bypass is taken',
  );
  assert.equal(Math.min(...ring.map(off)), 2, 'off the middle');
  const tight = dressed.replace('style = k.court', 'style = k.crowded');
  const refused = regional.planRegionalWorld(inputOf(1, tight));
  assert.ok(!refused.ok && refused.error.code === 'world.no-room', 'no room for the centre');
  assert.ok(
    hung.plan.zones.some((zone) => zone.kit.size === 2),
    'the files of what was set',
  );
  // A house on a slope shows its foundation: under its floor and against the cut.
  const faced = tilesOf(hung.plan).flatMap(({ contacts }) => contacts.filter((cell) => cell.face));
  assert.deepEqual([...new Set(faced.map(({ bearing }) => bearing))].sort(), [false, true]);
  // A way takes no `edge` share; where it climbs it is stair from side to side, banked.
  const trail = tilesOf(hung.plan).flatMap((tile) => tile.ground);
  const byCell = new Map(trail.map((cell) => [`${cell.x},${cell.z}`, cell]));
  const beside = ({ x, z }: { x: number; z: number }) =>
    ['1,0', '-1,0', '0,1', '0,-1'].flatMap((step) => {
      const [dx = 0, dz = 0] = step.split(',').map(Number);
      return byCell.get(`${x + dx},${z + dz}`) ?? [];
    });
  const paved = (cell: (typeof trail)[number], name: string) => cell.paving?.endsWith(name);
  const way = trail.filter((cell) => paved(cell, 'trod'));
  assert.ok(way.length > 0 && way.every((cell) => cell.material === 0), 'an edge share on a way');
  const steps = trail.filter((cell) => paved(cell, 'flight'));
  assert.ok(steps.length > 0, 'the trail climbs without a stair');
  for (const cell of way.filter((c) => c.surface === 'street'))
    assert.ok(
      beside(cell).every((n) => n.surface === 'verge' || n.surface === 'walk' || n.y === cell.y),
      `no stair at ${cell.x},${cell.z}`,
    );
  const banks = trail.filter((cell) => paved(cell, 'wall'));
  assert.ok(banks.length > 0 && banks.every((c) => c.surface === 'verge'), 'no bank by the steps');
  assert.ok(
    banks.every((c) => beside(c).some((n) => paved(n, 'flight'))),
    'a bank alone',
  );
  // A waterfront street builds the land to the water out: paved, faced, coped at the water, and
  // the houses on it stand at its level.
  const moored = `${TOWN} populate skiffs { along = main; use = k.spare; count = 1;
    support = water; }`;
  const shore = regional.planRegionalWorld(inputOf(1, moored, 'k.dressed'));
  assert.ok(shore.ok, shore.ok ? '' : shore.error.message);
  const wharfs = tilesOf(shore.plan);
  const wet = new Set(
    wharfs.flatMap(({ terrain: { minX, minZ, tileBlocks, waterKind } }) =>
      [...waterKind.keys()].flatMap((at) =>
        waterKind[at] ? `${minX + (at % tileBlocks)},${minZ + Math.floor(at / tileBlocks)}` : [],
      ),
    ),
  );
  const laid = wharfs.flatMap((tile) => tile.ground);
  const quay = laid.filter((cell) => cell.surface === 'quay');
  assert.ok(quay.length > 0 && quay.every((cell) => cell.face?.paving.endsWith('faced')));
  const coped = new Set(
    laid.filter((c) => c.paving?.endsWith('coped')).map((c) => `${c.x},${c.z}`),
  );
  const atWater = ({ x, z }: { x: number; z: number }) =>
    [`${x + 1},${z}`, `${x - 1},${z}`, `${x},${z + 1}`, `${x},${z - 1}`].some((c) => wet.has(c));
  const kerb = quay.filter((cell) => atWater(cell) && !paved(cell, 'flight'));
  assert.ok(coped.size > 0 && kerb.every((c) => coped.has(`${c.x},${c.z}`)));
  // Under a house at the water the quay stays, so the wall has no hole.
  const built = new Set(quay.map((cell) => `${cell.x},${cell.z}`));
  const under = wharfs
    .flatMap((tile) => tile.structures)
    .flatMap(({ footprint: { minX, minZ, maxX, maxZ } }) =>
      Array.from({ length: (maxX - minX + 1) * (maxZ - minZ + 1) }, (_, at) => ({
        x: minX + (at % (maxX - minX + 1)),
        z: minZ + Math.floor(at / (maxX - minX + 1)),
      })),
    )
    .filter(({ x, z }) => !wet.has(`${x},${z}`) && atWater({ x, z }));
  assert.ok(under.length > 0 && under.every(({ x, z }) => built.has(`${x},${z}`)), 'a hole');
  for (const { id, origin, footprint } of wharfs.flatMap((tile) => tile.structures)) {
    const near = quay.filter(
      ({ x, z }) =>
        x >= footprint.minX - 1 &&
        x <= footprint.maxX + 1 &&
        z >= footprint.minZ - 1 &&
        z <= footprint.maxZ + 1,
    );
    assert.ok(
      near.every((cell) => Math.abs(cell.y - origin.y) <= 1),
      `${id} at ${origin.y} off its quay at ${near.map((cell) => cell.y)}`,
    );
  }
  // A rule of a wall hangs its things under the edge of a drop, against its face.
  const hangs = wharfs
    .flatMap((tile) => tile.objects)
    .filter(({ id }) => id.startsWith('edge:course:'));
  assert.ok(hangs.length > 0, 'nothing on the face of the quay');
  for (const { id, origin, facing } of hangs) {
    const [x, z] = [origin.x + facing.dx, origin.z + facing.dz];
    const over = laid.find((cell) => cell.x === x && cell.z === z);
    assert.ok(over && origin.y < over.y, `${id} hangs on nothing`);
  }
  // On a house it hangs from the foot on any wall, clear of the doors; with no face listed for
  // vines nothing drapes from the top.
  const [mounted, draped] = ['mounted', 'draped'].map((rule) =>
    wharfs.flatMap((tile) => tile.objects).filter(({ id }) => id.startsWith(`edge:${rule}:`)),
  );
  assert.ok(mounted!.length > 0 && draped!.length === 0, `${mounted!.length} on the walls`);
  const houses = wharfs.flatMap((tile) => tile.structures);
  for (const { id, origin, facing } of mounted!) {
    const [x, z] = [origin.x + facing.dx, origin.z + facing.dz];
    const house = houses.find(
      ({ footprint: f }) => x >= f.minX && x <= f.maxX && z >= f.minZ && z <= f.maxZ,
    );
    assert.equal(house?.origin.y, origin.y, `${id} is on no wall`);
    for (const { threshold } of house!.doors)
      assert.ok(Math.abs(threshold.x - x) + Math.abs(threshold.z - z) > 1, `${id} by a door`);
  }
  // Beside what berths, a water stair steps down from the quay; nothing stands on it.
  const stair = quay.filter((cell) => paved(cell, 'flight'));
  assert.ok(stair.length >= 2, `${stair.length} steps to the water`);
  const fills = wharfs.flatMap((tile) => tile.objects);
  for (const { x, z, y } of stair) {
    assert.ok(
      quay.some((n) => Math.abs(n.x - x) + Math.abs(n.z - z) === 1 && n.y > y),
      `${x},${z} is no step`,
    );
    const on = fills.find(
      ({ footprint: f, origin }) =>
        origin.y === y && x >= f.minX && x <= f.maxX && z >= f.minZ && z <= f.maxZ,
    );
    assert.equal(on?.id, undefined);
  }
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
  // A crown two blocks up stays over a street that keeps two blocks free, also across the
  // border of its tile; over one that keeps three it is refused.
  const tileOf = (x: number, z: number) => `${Math.floor(x / 32)},${Math.floor(z / 32)}`;
  const overStreet = (tiles: typeof dense) => {
    const open = new Set(tiles.flatMap((t) => t.ground).map((c) => `${c.x},${c.z}`));
    return tiles
      .flatMap((t) => t.objects)
      .filter(({ id }) => id.includes('woodtrees'))
      .map(({ origin, footprint }) => {
        const reaches = cellsOf(footprint, 2).filter((c) => open.has(String(c)));
        return reaches.filter(([x, z]) => tileOf(x, z) !== tileOf(origin.x, origin.z));
      });
  };
  assert.ok(
    overStreet(dense).some((cells) => cells.length > 0),
    'no crown over the next tile',
  );
  const tall = regional.planRegionalWorld(inputOf(1, `${core} ${crowd}`, 'k.dressed'));
  assert.ok(tall.ok);
  assert.ok(
    overStreet(tilesOf(tall.plan)).every((cells) => cells.length === 0),
    'under 3b',
  );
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
       zone q { on = ground; scale = small; density = k.outer; size = (40b, 40b); civic = c; }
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
