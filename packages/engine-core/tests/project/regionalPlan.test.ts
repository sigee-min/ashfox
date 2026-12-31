import assert from 'node:assert/strict';
import * as regional from '../../src/compiler/world/regional';
import { registerTest } from '../support/pending';
import {
  checkTown,
  compile,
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

// A few houses give a street to dress and a quay; the whole town is checked once.
const CORE = `place homes { in = core; use = [k.unit, k.hall]; count = 2; front = main; }
  place wharf { in = core; use = m.unit; count = 1; support = shore; }
  populate lamps { along = main; use = k.post; spacing = 10b; }`;
const FEW = `${CORE} ${TOWN.slice(TOWN.indexOf('  zone w'))}`;
// A small zone with land for four halls and frontage for two, so the search ends on its own.
const CRAMPED = `zone q { on = ground; scale = small; density = k.outer; size = (48b, 48b); civic = c;
    at = (-50b, -40b); frame = terrain; loops = 0; walk_width = 2; walk_surface = k.paving; }
  plaza c { in = q; size = (5b, 5b); at = (-12b, 0b); frame = zone; links = [d]; style = k.yard; }
  plaza d { in = q; size = (5b, 5b); at = (12b, 0b); frame = zone; tolerance = 12b; style = k.yard; }
  path tq { in = q; rank = access; street = k.lane; from = c; to = d; surface = k.paving; }
  place x { in = q; use = k.hall; count = 4; }`;

const run = async (): Promise<void> => {
  checkTown(4);
  // A way that has to cross water needs the pier its path permits; the deck shows that surface.
  const far = TOWN.slice(TOWN.indexOf('  zone w')).replace('at = (-55b, 40b)', 'at = (0b, 0b)');
  const crossing = () =>
    regional.planRegionalWorld(
      inputOf(1, far.replace('to = b;', 'to = b; pier = k.coped;'), 'k.lane', 'strait'),
    );
  const piered = crossing();
  assert.ok(piered.ok);
  const laidOver = tilesOf(piered.plan).flatMap((tile) => tile.ground);
  const replay = crossing();
  assert.ok(replay.ok);
  assert.deepEqual(
    tilesOf(replay.plan).flatMap((tile) => tile.ground),
    laidOver,
  );
  const deck = laidOver.filter((cell) => cell.surface === 'bridge');
  assert.ok(deck.length > 0 && deck.every((cell) => cell.paving?.endsWith('coped')), 'no deck');
  // What a street and a square carry stands beside them, and a run ends in a post.
  const dressed = FEW.replace(
    'rank = access; street = k.lane; surface = k.paving',
    'rank = access; street = k.dressed; surface = k.trod',
  ).replace('links = [b]; style = k.yard', 'links = [b]; style = k.court');
  const hung = regional.planRegionalWorld(inputOf(1, dressed));
  assert.ok(hung.ok, hung.ok ? '' : hung.error.message);
  const things = tilesOf(hung.plan).flatMap((tile) => tile.objects);
  room(tilesOf(hung.plan));
  const of = (rule: string, from: Readonly<typeof things> = things) =>
    from.filter(({ id }) => id.startsWith(`edge:${rule}:`));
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
  // One thing stands in the middle with its bypass free; a square without that room is refused (below).
  const [middle, ...more] = of('center');
  assert.ok(middle && more.length === 0, 'one thing in the middle');
  const off = ({ origin: { x, z } }: (typeof things)[number]) =>
    Math.max(Math.abs(x - middle.origin.x), Math.abs(z - middle.origin.z));
  const clear = things.every((thing) => thing === middle || off(thing) > 1);
  assert.ok(clear, 'the bypass is taken');
  assert.equal(Math.min(...ring.map(off)), 2, 'off the middle');
  const tight = dressed.replace('style = k.court', 'style = k.crowded');
  const sized = hung.plan.zones.some((zone) => zone.kit.size === 2);
  assert.ok(sized, 'the files of what was set');
  // A house on a slope shows its foundation: under its floor and against the cut.
  const faced = tilesOf(hung.plan).flatMap(({ contacts }) => contacts.filter((cell) => cell.face));
  assert.deepEqual([...new Set(faced.map(({ bearing }) => bearing))].sort(), [false, true]);
  // A way takes no `edge` share; where it climbs it is stair from side to side, banked.
  const trail = tilesOf(hung.plan).flatMap((tile) => tile.ground);
  const byCell = new Map(trail.map((cell) => [`${cell.x},${cell.z}`, cell]));
  const around = ({ x, z }: { x: number; z: number }) =>
    [-1, 1].flatMap((d) => [`${x + d},${z}`, `${x},${z + d}`]);
  const beside = (cell: (typeof trail)[number]) =>
    around(cell).flatMap((key) => byCell.get(key) ?? []);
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
  const banked = banks.every(
    (c) => c.surface === 'verge' && beside(c).some((n) => paved(n, 'flight')),
  );
  assert.ok(banks.length > 0 && banked, 'no bank by the steps');
  // A waterfront street builds the land to the water out: paved, faced, coped at the water, and
  // the houses on it stand at its level.
  const moored = `${CORE} populate skiffs { along = main; use = k.spare; count = 1;
    support = water; }`;
  const shore = regional.planRegionalWorld(inputOf(2, moored, 'k.dressed'));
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
  const coped = new Set(laid.filter((c) => paved(c, 'coped')).map((c) => `${c.x},${c.z}`));
  const atWater = (cell: { x: number; z: number }) => around(cell).some((c) => wet.has(c));
  const kerb = quay.filter((cell) => atWater(cell) && !paved(cell, 'flight'));
  assert.ok(coped.size > 0 && kerb.every((c) => coped.has(`${c.x},${c.z}`)));
  // Under a house at the water the quay's wall stays, also where a walk crosses it.
  const level = new Map(quay.map((cell) => [`${cell.x},${cell.z}`, cell.y]));
  const houses = wharfs.flatMap((tile) => tile.structures);
  const under = houses
    .flatMap(({ footprint }) => cellsOf(footprint))
    .filter(([x, z]) => !wet.has(`${x},${z}`) && atWater({ x, z }));
  const walled = laid.filter((cell) => cell.face?.paving.endsWith('faced'));
  const wall = new Set(walled.map((cell) => `${cell.x},${cell.z}`));
  assert.ok(under.length > 0 && under.every((cell) => wall.has(String(cell))), 'a hole');
  for (const { id, origin, footprint } of houses) {
    const near = cellsOf(footprint, 1).flatMap((cell) => level.get(String(cell)) ?? []);
    assert.ok(
      near.every((y) => Math.abs(y - origin.y) <= 1),
      `${id} at ${origin.y} off its quay at ${near}`,
    );
  }
  // A wall rule hangs its things under the edge of a drop, against its face, or from the foot
  // of a house wall; with no face listed for vines nothing drapes from the top.
  const fills = wharfs.flatMap((tile) => tile.objects);
  const [hangs, mounted, draped] = ['course', 'mounted', 'draped'].map((rule) => of(rule, fills));
  assert.ok(hangs!.length > 0 && mounted!.length > 0 && draped!.length === 0, 'the walls');
  // A wall rule keeps its clear of openings, walks and doors: without either more would hang here.
  assert.ok(mounted!.length <= 47, `${mounted!.length} mounted`);
  // On the turned hall the first station is beside the porch. Only a loose spacing
  // can reach the next clear face. The other three walls keep their original mounts.
  const hall = inputOf(
    2,
    'place homes { in = core; use = k.hall; count = 1; front = main; }',
    'k.dressed',
  );
  const [kit, ...rest] = hall.packs;
  const rule = kit?.content.mounted;
  assert.ok(kit && rule?.kind === 'edge');
  const mounts = (far: number) => {
    const mounted = { ...rule, density: undefined, spacing: [14, far] as const };
    const packs = [{ ...kit, content: { ...kit.content, mounted } }, ...rest];
    const result = regional.planRegionalWorld({ ...hall, packs });
    assert.ok(result.ok);
    const { ground, structures, objects } = result.plan.zones[0]!;
    assert.equal(structures[0]!.rotation, 1);
    const { x, z } = structures[0]!.doors[0]!.threshold;
    const porch = ground.find((c) => c.x === x - 1 && c.z === z);
    assert.equal(porch?.surface, 'walk');
    assert.equal(porch.y, structures[0]!.origin.y);
    const missed = result.plan.warnings.filter((w) => w.message.includes('"mounted"'));
    assert.equal(missed.length, far === 14 ? 1 : 0);
    if (missed.length)
      assert.match(missed[0]!.message, new RegExp(`leaves 1 .*first at ${x + 1},${z - 1}`));
    return of('mounted', objects).map(({ origin: o }) => `${o.x - x},${o.z - z}`);
  };
  const otherWalls = ['-12,-1', '-6,7', '-6,-7'];
  assert.deepEqual(mounts(18), ['0,-3', ...otherWalls]);
  assert.deepEqual(mounts(14), otherWalls);
  assert.deepEqual(mounts(18), ['0,-3', ...otherWalls]);
  assert.match(shore.plan.warnings.map((w) => w.message).join(), /"draped" leaves \d+ of its/);
  for (const { id, origin, facing } of hangs!) {
    const [x, z] = [origin.x + facing.dx, origin.z + facing.dz];
    const over = laid.find((cell) => cell.x === x && cell.z === z);
    assert.ok(over && origin.y < over.y, `${id} hangs on nothing`);
  }
  // Beside what berths, a water stair steps down from the quay with nothing on it; a street
  // where nothing berths has none.
  const stairs = (cells: typeof laid) =>
    cells.filter((cell) => cell.surface === 'quay' && paved(cell, 'flight'));
  const held = fills.flatMap(({ footprint, origin }) =>
    cellsOf(footprint).map((cell) => `${cell},${origin.y}`),
  );
  const free = stairs(laid).every(
    (cell) =>
      !held.includes(`${cell.x},${cell.z},${cell.y}`) &&
      around(cell).some((key) => (level.get(key) ?? -Infinity) > cell.y),
  );
  assert.ok(stairs(laid).length >= 2 && free, 'no steps to the water');
  const bare = regional.planRegionalWorld(inputOf(2, CORE, 'k.dressed'));
  assert.ok(bare.ok);
  assert.equal(stairs(tilesOf(bare.plan).flatMap((tile) => tile.ground)).length, 0);
  const crowd = `populate woodtrees { in = core; use = k.tree; density = 0.2; }
  populate zlowtrees { in = core; use = k.lowtree; density = 0.2; }
  populate cats { in = core; use = k.cats; density = 0.05; }
  populate crowd { in = core; use = k.post; density = 1; }`;
  const full = regional.planRegionalWorld(inputOf(1, `${CORE} ${crowd}`));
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
      .flatMap(({ origin, footprint }) =>
        cellsOf(footprint, 2).filter(
          (c) => open.has(String(c)) && tileOf(...c) !== tileOf(origin.x, origin.z),
        ),
      );
  };
  assert.ok(overStreet(dense).length > 0, 'no crown over the next tile');
  const tall = regional.planRegionalWorld(inputOf(1, `${CORE} ${crowd}`, 'k.dressed'));
  assert.ok(tall.ok);
  assert.equal(overStreet(tilesOf(tall.plan)).length, 0, 'under 3b');
  // The arm of a turned thing is never over a street, a house or a walk, though the thing is by
  // one; an empty corner of its bounds may be.
  const arm: Record<string, number[]> = { '0,1': [1, 0], '1,0': [0, -1], '0,-1': [-1, 0] };
  const arms = `populate zarms { in = core; use = k.arm; density = 1; }`;
  const armed = regional.planRegionalWorld(inputOf(7, `${CORE} ${arms}`));
  assert.ok(armed.ok);
  const armedTiles = tilesOf(armed.plan);
  const streets = new Map(armedTiles.flatMap((t) => t.ground).map((c) => [`${c.x},${c.z}`, c.y]));
  const kept = new Set([
    ...armedTiles
      .flatMap((t) => t.ground)
      .flatMap((c) => (c.surface === 'walk' ? `${c.x},${c.z}` : [])),
    ...armedTiles.flatMap((t) => t.structures).flatMap((s) => cellsOf(s.footprint).map(String)),
  ]);
  const turns = new Set<string>();
  let [by, over, seam] = [0, 0, 0];
  for (const { id, facing, origin, footprint } of armedTiles.flatMap((t) => t.objects)) {
    if (!id.includes('zarms')) continue;
    const [ax = 0, az = 1] = arm[`${facing.dx},${facing.dz}`] ?? [];
    // Too low for a walker on the street at a cell beside the thing.
    const low = (x: number, z: number) =>
      origin.y + 2 - (streets.get(`${origin.x + x},${origin.z + z}`) ?? -Infinity) < 4;
    assert.ok(!low(ax, az) && !low(2 * ax, 2 * az), `the arm of ${id} is over a street`);
    by += Number(low(-ax, -az) || low(az, ax) || low(-az, -ax));
    const tips = [1, 2].map((n) => [origin.x + n * ax, origin.z + n * az] as const);
    assert.ok(!tips.some((c) => kept.has(String(c))), `the arm of ${id} is over a house or walk`);
    turns.add(`${ax},${az}`);
    over += Number(cellsOf(footprint, 2).some((c) => kept.has(String(c))));
    seam += Number(tips.some((c) => tileOf(...c) !== tileOf(origin.x, origin.z)));
  }
  assert.deepEqual([turns.size, over > 0, seam > 0], [4, true, true], 'turns, corners, seam');
  assert.ok(by > 0, 'nothing with an arm stands by a street');
  const grown = (density: number) => {
    const asked = `populate trees { in = core; use = k.tree; density = ${density}; }`;
    const result = regional.planRegionalWorld(inputOf(1, asked));
    assert.ok(result.ok);
    return result.plan.zones.flatMap((zone) => zone.objects).length;
  };
  const [thin, thick] = [grown(0.001), grown(0.002)];
  assert.ok(thin > 0 && thick > 1.8 * thin && thick < 2.2 * thin, `${thin} and ${thick} trees`);
  /** A source change, the code it is refused with, what the error marks, and the terrain. */
  type Refused = [blocks: string, code: string, mark?: string, preset?: string];
  const refusals: Refused[] = [
    [far, 'slope', 'path trail', 'strait'],
    [tight, 'no-room', 'plaza a'],
    ['place x { in = core; use = [k.unit, k.walled]; count = 2; }', 'unreachable-door'],
    ['place x { in = core; use = k.unit; count = 1; support = shore; }', 'unreachable-door'],
    ['place x { in = core; use = k.attic; count = 1; }', 'no-front-port'],
    [CRAMPED, 'search_exhausted', 'place x'],
    [
      `plaza c { in = q; size = (5b, 5b); links = [d]; style = k.yard; }
       zone q { on = ground; scale = small; density = k.outer; size = (40b, 40b); civic = c; }
       plaza d { in = q; size = (5b, 5b); style = k.yard; }`,
      'invalid_input',
    ],
    ['populate x { in = core; use = k.post; count = 99999; }', 'no-room'],
    ['populate x { in = core; use = k.post; count = 9999; support = water; }', 'no-room'],
  ];
  for (const [blocks, code, mark = blocks.slice(0, 7), preset] of refusals) {
    const result = regional.planRegionalWorld(inputOf(1, blocks, 'k.lane', preset));
    assert.ok(!result.ok, blocks);
    assert.equal(result.error.code, `world.${code}`, blocks);
    const marked = read('a/world.ashfox')!.slice(result.error.span.start.offset);
    assert.ok(marked.startsWith(mark), `${code} marks ${marked.slice(0, 20)}`);
  }
  const heard = (blocks: string) => {
    const result = regional.planRegionalWorld(inputOf(1, `audio = k.calm; ${blocks}`));
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    return result.plan.warnings.map((warning) => warning.message);
  };
  const shelf = 'shelf matches no height in w';
  assert.deepEqual(heard(FEW), [shelf], 'water and houses are there');
  assert.deepEqual(heard(''), ['hearth matches no building in w', shelf]);
  const wide = regional.planRegionalWorld({ ...inputOf(1, ''), objectOf: () => grid([3, 1, 1]) });
  assert.equal(wide.ok || wide.error.code, 'world.decoration-too-large');
  const entry = { ...inputOf(1, TOWN), packages: read.packages!, readSource: read };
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
  for (const other of ['a', 'z']) {
    for (const [z, clear] of [
      [0, true],
      [4, false],
      [5, false],
    ] as const) {
      const result = regional.planRegionalWorld(
        inputOf(
          1,
          `
        zone ${other} { on = ground; scale = small; density = k.outer; }
        place room { in = core; use = m.hall; count = 1; at = (0b,40b,0b); mount = floating; }
        place beam { in = ${other}; use = m.deck; count = 1; at = (3b,42b,${z}b); mount = floating; }`,
        ),
      );
      assert.equal(result.ok, clear, result.ok ? '' : result.error.message);
      if (!result.ok) assert.equal(result.error.code, 'world.invalid-placement');
    }
  }
  for (const name of ['hall', 'court', 'reversed']) {
    const input = inputOf(
      1,
      `place a { in = core; use = m.${name}; count = 1; at = (0b, 40b, 4b); turn = 1; mount = floating; }
      place b { in = core; use = m.${name}; count = 1; at = (24b, 40b, -4b); turn = 3; mount = floating; }
      place span { in = core; use = m.deck; count = 1; join = bridge; start = a.gate; end = b.gate; }`,
    );
    const result = regional.planRegionalWorld(input);
    if (name === 'reversed')
      assert.match(result.ok ? '' : result.error.message, /unique exterior socket/);
    else assert.ok(result.ok, result.ok ? '' : name + ': ' + result.error.message);
    const ports = input.intent.places.find((p) => p.name === 'a')!.use[0]!.ports!;
    assert.deepEqual(
      ports.map((p) => [p.outward, ...p.cell, p.widthBlocks, p.heightTicks]),
      [[{ dx: 0, dz: 1 }, 5, 2, 7, 3, 4]],
    );
    if (name === 'reversed') continue;
    // A three-wide door leaves no legal chair position in this two-row hall.
    const file = 'a/entry.ashfox';
    const source = read(`a/${name}.ashfox`)!;
    const turned = source
      .replace('(9b,6b,12b)', '(12b,6b,9b)')
      .replace('floor ground', 'prefab unit { floor ground')
      .replace(/anchor gate [^}]*}/, '} place unit { at = (11b,0b,0b); rotate = 90; }');
    for (const body of [source, turned]) {
      put(file, body);
      const cells = compile(file).interiors![0]!.playable_meta.clear_path_cells;
      const entry = cells.map(([x, y, z]) => (body === turned ? [z, y, 11 - x] : [x, y, z]));
      assert.deepEqual(
        entry.sort(),
        [3, 4, 5].flatMap((x) => [
          [x, 1, 5],
          [x, 1, 6],
        ]),
      );
      const chair = 'place tall { asset = chair; at = (4,1,5); facing = north; }';
      const furnished = body
        .replace('import ', 'import "std/asset/furniture/oak_chair" as chair; import ')
        .replace('arch = rustic; }', `arch = rustic; } ${chair}`);
      put(file, furnished);
      assert.throws(() => compile(file), /prop tall has no free supported placement/);
    }
  }
};

registerTest(run());
