import assert from 'node:assert/strict';
import * as regional from '../../src/compiler/world/regional';
import { roadOf } from '../../src/compiler/world/regional/roadGraph';
import { registerTest } from '../support/pending';
import { checkTown, inputOf, tilesOf, TOWN, room, cellsOf } from '../support/regionalplan';

const CORE = `place homes { in = core; use = [k.unit, k.hall]; count = 2; front = main; }
  place wharf { in = core; use = m.unit; count = 1; support = shore; }
  populate lamps { along = main; use = k.post; spacing = 10b; }`;
const STRAIT = TOWN.slice(TOWN.indexOf('  zone w')).replace('at = (-55b, 40b)', 'at = (0b, 0b)');
const DRESSED = `zone w { on = ground; scale = small; density = k.outer; size = (24b, 24b); at = (0b, 0b); frame = terrain; loops = 0; civic = a; walk_width = 2; walk_surface = k.paving; }
  plaza a { in = w; size = (5b, 5b); at = (-8b, -8b); frame = zone; links = [b]; style = k.court; }
  path trail { in = w; rank = access; street = k.dressed; surface = k.trod; from = a; to = b; }
  plaza b { in = w; size = (5b, 5b); at = (8b, 8b); frame = zone; tolerance = 4b; style = k.yard; }`;
const FLAT_STREET = `zone core { on = ground; scale = small; density = k.inner; size = (16b, 16b); at = (0b, 0b); frame = terrain; loops = 0; civic = a; walk_width = 2; walk_surface = k.paving; }
  plaza a { in = core; size = (3b, 3b); at = (-5b, -5b); frame = zone; links = [b]; style = k.yard; }
  plaza b { in = core; size = (3b, 3b); at = (-5b, 5b); frame = zone; tolerance = 2b; style = k.yard; }
  path main { in = core; rank = local; street = k.dressed; surface = k.paving; from = a; to = b; }`;
// A small zone with land for four halls and frontage for two, so the search ends on its own.
const CRAMPED = `zone q { on = ground; scale = small; density = k.outer; size = (24b, 24b); civic = c; at = (0b, 0b); frame = terrain; loops = 0; walk_width = 2; walk_surface = k.paving; }
  plaza c { in = q; size = (3b, 3b); at = (-8b, 0b); frame = zone; links = [d]; style = k.yard; }
  plaza d { in = q; size = (3b, 3b); at = (8b, 0b); frame = zone; tolerance = 4b; style = k.yard; }
  path tq { in = q; rank = access; street = k.lane; from = c; to = d; surface = k.paving; }
  place x { in = q; use = k.hall; count = 4; }`;

const around = ({ x, z }: { x: number; z: number }) =>
  [-1, 1].flatMap((d) => [`${x + d},${z}`, `${x},${z + d}`]);
const paved = (cell: regional.RegionalTile['ground'][number], name: string) =>
  cell.paving?.endsWith(name);
const ofRule = (rule: string, from: readonly regional.PlacedObject[]) =>
  from.filter(({ id }) => id.startsWith(`edge:${rule}:`));
const tileOf = (x: number, z: number) => `${Math.floor(x / 32)},${Math.floor(z / 32)}`;

/** A lit world: its tiles and road lights in id order, which keep their distance. */
const lit = (blocks: string, over: object = {}, preset = 'flat', size = 64) => {
  const input = inputOf(1, blocks, { preset, size, bare: true });
  const [kit, ...rest] = input.packs;
  const beam = { ...kit!.content.beam!, ...over } as unknown as { separation: number };
  const packs = [{ ...kit!, content: { ...kit!.content, beam } }, ...rest] as typeof input.packs;
  const result = regional.planRegionalWorld({ ...input, packs });
  assert.ok(result.ok, result.ok ? '' : result.error.message);
  const tiles = tilesOf(result.plan);
  const lamps = tiles.flatMap((t) => t.objects).filter((o) => o.id.startsWith('light:'));
  lamps.sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const [at, { origin: a }] of lamps.entries())
    for (const { origin: b, id } of lamps.slice(at + 1))
      assert.ok(Math.hypot(a.x - b.x, a.z - b.z) >= beam.separation, `${id} crowds`);
  return { tiles, lamps, warnings: result.plan.warnings };
};
/** A zone with a lit street between two squares. */
const road = (id: string, x: number, width: number, a: number[], b: number[]) =>
  `zone ${id} { on = ground; scale = small; density = k.outer; size = (${width}b, 48b); at = (${x}b, 0b); frame = terrain; loops = 0; civic = ${id}a; walk_width = 2; walk_surface = k.paving; }
  plaza ${id}a { in = ${id}; size = (3b, 3b); at = (${a[0]}b, ${a[1]}b); frame = zone; tolerance = 4b; style = k.yard; }
  plaza ${id}b { in = ${id}; size = (3b, 3b); at = (${b[0]}b, ${b[1]}b); frame = zone; tolerance = 4b; style = k.yard; }
  path ${id}p { in = ${id}; rank = local; street = k.lit; surface = k.paving; from = ${id}a; to = ${id}b; }`;
const pinAt = (id: number, x: number, y: number, z: number) =>
  `at p${id} { use = k.post; position = (${x}b, ${y / 2}b, ${z}b); facing = west; mount = floor; }`;

const cases: readonly (() => void)[] = [
  () => checkTown(4),
  // A way that has to cross water needs the pier its path permits; the deck shows that surface,
  // and a lit one has a lamp at each end of the deck and none on it.
  () => {
    const over = STRAIT.replace('to = b;', 'to = b; pier = k.coped;').replace('k.lane', 'k.lit');
    const { tiles, lamps } = lit(over, {}, 'strait');
    const laidOver = tiles.flatMap((tile) => tile.ground);
    assert.deepEqual(lit(over, {}, 'strait').tiles, tiles);
    const deck = laidOver.filter((cell) => cell.surface === 'bridge');
    assert.ok(deck.length > 0 && deck.every((cell) => cell.paving?.endsWith('coped')), 'no deck');
    const span = deck.map(({ x }) => x);
    const beyond = (end: number, way: number) =>
      lamps.some(({ origin: { x } }) => (x - end) * way > 0 && (x - end) * way <= 6);
    assert.ok(beyond(Math.min(...span), -1) && beyond(Math.max(...span), 1), 'a dark deck end');
    assert.ok(lamps.every(({ origin }) => !deck.some((c) => c.x === origin.x && c.z === origin.z)));
  },
  // What a street and a square carry stands beside them, and a run ends in a post.
  () => {
    const hung = regional.planRegionalWorld(
      inputOf(1, DRESSED, { preset: 'slope', size: 24, bare: true }),
    );
    assert.ok(hung.ok, hung.ok ? '' : hung.error.message);
    const tiles = tilesOf(hung.plan);
    const things = tiles.flatMap((tile) => tile.objects);
    room(tiles);
    const [rails, ring] = [ofRule('railing', things), ofRule('lamp_row', things)];
    const posts = rails.filter((thing) => thing.packId.endsWith('post'));
    assert.ok(posts.length > 0 && rails.length > 3 * posts.length, `${posts.length} posts`);
    assert.ok(new Set(rails.map(({ facing }) => `${facing.dx},${facing.dz}`)).size > 1, 'one side');
    for (const { id, packId, origin } of rails) {
      const near = rails.filter(
        ({ origin: at }) => Math.max(Math.abs(at.x - origin.x), Math.abs(at.z - origin.z)) === 1,
      );
      assert.ok(near.length >= 2 || packId.endsWith('post'), `a run ends in ${id}`);
    }
    assert.ok(ring.length >= 2, `${ring.length} lamps round the square`);
    // One thing stands in the middle with its bypass free; a square without that room is refused (below).
    const [middle, ...more] = ofRule('center', things);
    assert.ok(middle && more.length === 0, 'one thing in the middle');
    const off = ({ origin: { x, z } }: (typeof things)[number]) =>
      Math.max(Math.abs(x - middle.origin.x), Math.abs(z - middle.origin.z));
    assert.ok(
      things.every((thing) => thing === middle || off(thing) > 1),
      'the bypass is taken',
    );
    assert.equal(Math.min(...ring.map(off)), 2, 'off the middle');
    assert.deepEqual(
      [...hung.plan.zones[0]!.kit.values()].sort(),
      ['a/post.ashfox', 'a/rail.ashfox', 'a/stone.ashfox'],
      'the files of what was set',
    );
    // A house on a slope shows its foundation: under its floor and against the cut.
    const sloped = regional.planRegionalWorld(
      inputOf(
        1,
        `${FLAT_STREET.replace('street = k.dressed', 'street = k.lane')} place home { in = core; use = k.hall; count = 1; front = main; }`,
        { preset: 'slope', size: 16, bare: true },
      ),
    );
    assert.ok(sloped.ok, sloped.ok ? '' : sloped.error.message);
    const faced = tilesOf(sloped.plan).flatMap(({ contacts }) =>
      contacts.filter((cell) => cell.face),
    );
    assert.deepEqual([...new Set(faced.map(({ bearing }) => bearing))].sort(), [false, true]);
    // A way takes no `edge` share; where it climbs it is stair from side to side, banked.
    const trail = tiles.flatMap((tile) => tile.ground);
    const byCell = new Map(trail.map((cell) => [`${cell.x},${cell.z}`, cell]));
    const beside = (cell: (typeof trail)[number]) =>
      around(cell).flatMap((k) => byCell.get(k) ?? []);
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
  },
  // A waterfront street builds the land to the water out: paved, faced, coped at the water, and
  // the houses on it stand at its level.
  () => {
    const moored = `${CORE} populate skiffs { along = main; use = k.spare; count = 1; support = water; }`;
    const shore = regional.planRegionalWorld(inputOf(2, moored, { main: 'k.dressed' }));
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
    const wall = new Set(
      laid.filter((cell) => cell.face?.paving.endsWith('faced')).map((c) => `${c.x},${c.z}`),
    );
    assert.ok(under.length > 0 && under.every((cell) => wall.has(String(cell))), 'a hole');
    for (const { id, origin, footprint } of houses) {
      const near = cellsOf(footprint, 1).flatMap((cell) => level.get(String(cell)) ?? []);
      assert.ok(
        near.every((y) => Math.abs(y - origin.y) <= 1),
        `${id} at ${origin.y} off its quay at ${near}`,
      );
    }
    // A wall rule hangs its things under a drop, against a house wall, or drapes listed faces only.
    const fills = wharfs.flatMap((tile) => tile.objects);
    const [hangs, mounted, draped] = ['course', 'mounted', 'draped'].map((r) => ofRule(r, fills));
    assert.ok(hangs!.length > 0 && mounted!.length > 0 && draped!.length === 0, 'the walls');
    // A wall rule keeps its clear of openings, walks and doors: without either more would hang here.
    assert.ok(mounted!.length <= 13, `${mounted!.length} mounted`);
    assert.match(shore.plan.warnings.map((w) => w.message).join(), /"draped" leaves \d+ of its/);
    for (const { id, origin, facing } of hangs!) {
      const [x, z] = [origin.x + facing.dx, origin.z + facing.dz];
      const over = laid.find((cell) => cell.x === x && cell.z === z);
      assert.ok(over && origin.y < over.y, `${id} hangs on nothing`);
    }
    // Beside what berths, a water stair steps down from the quay; without a berth there is none.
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
    const bare = regional.planRegionalWorld(inputOf(2, CORE, { main: 'k.dressed' }));
    assert.ok(bare.ok);
    assert.equal(stairs(tilesOf(bare.plan).flatMap((tile) => tile.ground)).length, 0);
  },
  // On the turned hall a tight spacing misses stations blocked by openings; loose spacing reaches clear faces.
  () => {
    const hall = inputOf(
      2,
      `${FLAT_STREET} place homes { in = core; use = k.hall; count = 1; front = main; }`,
      { preset: 'flat', size: 16, bare: true },
    );
    const [kit, ...rest] = hall.packs;
    const rule = kit?.content.mounted;
    assert.ok(kit && rule?.kind === 'edge');
    const mounts = (far: number) => {
      const mounted = { ...rule, density: undefined, spacing: [6, far] as const };
      const packs = [{ ...kit, content: { ...kit.content, mounted } }, ...rest];
      const result = regional.planRegionalWorld({ ...hall, packs });
      assert.ok(result.ok, result.ok ? '' : result.error.message);
      const { ground, structures, objects } = result.plan.zones[0]!;
      assert.equal(structures[0]!.rotation, 3);
      const { x, z } = structures[0]!.doors[0]!.threshold;
      const porch = ground.find((c) => c.x === x && c.z === z);
      assert.equal(porch?.surface, 'walk');
      assert.equal(porch.y, structures[0]!.origin.y);
      const missed = result.plan.warnings.filter((w) => w.message.includes('"mounted"'));
      assert.equal(missed.length, far === 6 ? 1 : 0);
      if (missed.length)
        assert.match(missed[0]!.message, new RegExp(`leaves 3 .*first at ${x + 7},${z}`));
      return ofRule('mounted', objects).map(({ origin: o }) => `${o.x - x},${o.z - z}`);
    };
    const clearFaces = ['6,2', '5,3', '5,-3'];
    assert.deepEqual(mounts(8), clearFaces);
    assert.deepEqual(mounts(6), []);
    assert.deepEqual(mounts(8), clearFaces);
  },
  // A crown two blocks up stays over a street with 2b headroom across a tile border; 3b refuses it.
  () => {
    const crowd = `populate woodtrees { in = core; use = k.tree; density = 0.2; }
      populate zlowtrees { in = core; use = k.lowtree; density = 0.2; }
      populate cats { in = core; use = k.cats; density = 0.05; }
      populate crowd { in = core; use = k.post; density = 1; }`;
    const full = regional.planRegionalWorld(inputOf(1, `${CORE} ${crowd}`, { size: 64 }));
    assert.ok(full.ok, full.ok ? '' : full.error.message);
    const dense = tilesOf(full.plan);
    room(dense);
    // Things along a street stand on either side of it, looking back at it.
    const lamps = dense.flatMap((t) => t.objects).filter(({ id }) => id.includes('lamps'));
    assert.ok(
      lamps.some(({ facing }) => facing.dx === 1 || facing.dz === 1),
      'no lamp west/north',
    );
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
    const tall = regional.planRegionalWorld(
      inputOf(1, `${CORE} ${crowd}`, { main: 'k.dressed', size: 64 }),
    );
    assert.ok(tall.ok, tall.ok ? '' : tall.error.message);
    assert.equal(overStreet(tilesOf(tall.plan)).length, 0, 'under 3b');
  },
  // The arm of a turned thing is never over a street, house or walk, though an empty corner may be.
  () => {
    const arm: Record<string, number[]> = { '0,1': [1, 0], '1,0': [0, -1], '0,-1': [-1, 0] };
    const armed = regional.planRegionalWorld(
      inputOf(7, `${CORE} populate zarms { in = core; use = k.arm; density = 1; }`, { size: 96 }),
    );
    assert.ok(armed.ok, armed.ok ? '' : armed.error.message);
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
  },
  // Road lights at a T on a slope: by the way, never floating, in any source order.
  () => {
    const main = road('q', 0, 56, [-23, 0], [23, 0]);
    const stem = `plaza c { in = q; size = (3b, 3b); at = (0b, 20b); frame = zone; tolerance = 4b; style = k.yard; }
      path stem { in = q; rank = local; street = k.lit; surface = k.paving; from = c; to = qp; }`;
    const plan = (source = `${main} ${stem}`, over = {}) => lit(source, over, 'slope');
    const { tiles, lamps } = plan();
    assert.deepEqual(plan(`${stem} ${main}`).lamps, lamps, 'the source order moved a lamp');
    const rural = plan(undefined, { spacing: undefined }).lamps.map(({ id }) => id);
    assert.ok(rural.length < lamps.length, 'a long run is not divided');
    assert.ok(
      rural.every((id) => lamps.some((l) => l.id === id)),
      'moved',
    );
    const cells = tiles.flatMap((t) => t.ground);
    const ground = new Map(cells.map((c) => [`${c.x},${c.z}`, c]));
    const tall = new Map(
      tiles.flatMap(({ terrain: { minX, minZ, tileBlocks: n }, heights }) =>
        Array.from(heights, (h, i) => [`${minX + (i % n)},${minZ + Math.floor(i / n)}`, h]),
      ),
    );
    const way = cells.filter((c) => /street|junction|crossing/.test(c.surface));
    for (const { origin: o, id } of lamps) {
      const off = Math.min(...way.map((c) => Math.max(Math.abs(c.x - o.x), Math.abs(c.z - o.z))));
      assert.ok(off === 1 || off === 2, `${id} is ${off} off the way`);
      assert.ok(!around(o).some((key) => ground.get(key)?.shape === 'stair'), `${id} by a stair`);
      assert.equal(tall.get(`${o.x},${o.z}`), o.y, `${id} floats or is buried`);
    }
    const quarters = lamps
      .filter(({ origin: o }) => Math.hypot(o.x, o.z) <= 9)
      .map(({ origin: o }) => `${o.x > 0},${o.z > 0}`);
    assert.equal(new Set(quarters).size, 4, `quarters ${quarters}`);
    const onStone = lamps.map(({ origin: o }) => ground.get(`${o.x},${o.z}`)?.paving);
    assert.ok(onStone.join().includes('wall'), 'no plinth');
    const { x, y, z } = lamps.find((_, at) => !onStone[at]?.endsWith('wall'))!.origin;
    const moved = plan(`${main} ${stem} ${pinAt(0, x, y, z)}`).lamps;
    assert.ok(
      moved.every(({ origin: o }) => o.x !== x || o.z !== z),
      'taken',
    );
  },
  // Streets on both sides of a zone seam share one spacing, whichever zone is stated first.
  () => {
    const zones = [road('w', -12, 24, [9, -20], [9, 20]), road('e', 12, 24, [-9, -20], [-9, 20])];
    const order = (of: string[]) => lit(of.join(' '), { separation: 9 }).lamps.map((l) => l.id);
    const lamps = order(zones);
    assert.ok(lamps[0]!.includes(':-') && lamps.some((id) => /:\d+:/.test(id)), 'one side is dark');
    assert.deepEqual(order([...zones].reverse()), lamps, 'the zone order moved a lamp');
  },
  // Runs divide by ceil(length / 26): none up to 26, one, then two.
  () => {
    const row = (gap: number, more = '') => {
      const west = -(gap >> 1);
      const source = `${road('q', 0, 80, [west, 0], [gap + west, 0])} ${more}`;
      return lit(source, { spacing: 26 }, 'flat', 96);
    };
    const counts = [30, 31, 56, 57].map((gap) => row(gap).lamps.length);
    assert.deepEqual(counts, [2, 3, 3, 4]);
    const open = row(31).lamps;
    const pins = [-2, 1, 4].map((x, i) => pinAt(i, x, open[0]!.origin.y, -2));
    const blocked = row(31, pins.join(' '));
    assert.deepEqual(blocked.lamps, [open[0], open[1]]);
    assert.ok(blocked.warnings.some(({ code }) => code === 'light.omitted'));
  },
  // Where a street with lamps runs on without them, one anchor marks the mouth on the lit side.
  () => {
    const cells = (x: number) => Array.from({ length: 11 }, (_, i) => ({ x: x + i, z: 0 }));
    const line = (light: string | undefined, x: number) => ({ zone: 0, light, cells: cells(x) });
    const lines = [line(undefined, 10), line('city', 0)];
    const { anchors } = roadOf(lines, new Map(), (light) => light === 'city');
    const marked = anchors.map(({ node }) => `${node.x} ${node.light}`);
    assert.deepEqual(marked, ['0 city', '10 city', '20 undefined']);
  },
  // Refused worlds: unbridged water, crowded square, blocked/shore/attic doors, cramped/invalid/full zones.
  () => {
    type Land = Parameters<typeof inputOf>[2];
    const bare = { bare: true };
    const place = (u: string, extra = '') => `place x { in = core; use = ${u}; ${extra} }`;
    const pop = (n: number, extra = '') =>
      `populate x { in = core; use = k.post; count = ${n}; ${extra} }`;
    const crowded = DRESSED.replace('k.court', 'k.crowded');
    const badZone = `plaza c { in = q; size = (5b, 5b); links = [d]; style = k.yard; }
      zone q { on = ground; scale = small; density = k.outer; size = (16b, 16b); civic = c; }
      plaza d { in = q; size = (5b, 5b); style = k.yard; }`;
    const refusals: { source: string; code: string; mark?: string; land?: Land }[] = [
      {
        source: STRAIT,
        code: 'slope',
        mark: 'path trail',
        land: { preset: 'strait', size: 64, ...bare },
      },
      { source: crowded, code: 'no-room', mark: 'plaza a', land: { size: 24, ...bare } },
      { source: place('[k.unit, k.walled]', 'count = 2;'), code: 'unreachable-door' },
      {
        source: place('k.unit', 'count = 1; support = shore;'),
        code: 'unreachable-door',
        land: { preset: 'coast', size: 64 },
      },
      { source: place('k.attic', 'count = 1;'), code: 'no-front-port' },
      { source: CRAMPED, code: 'search_exhausted', mark: 'place x', land: { size: 24, ...bare } },
      { source: badZone, code: 'invalid_input', land: bare },
      { source: pop(99999), code: 'no-room' },
      { source: pop(9999, 'support = water;'), code: 'no-room', land: { preset: 'cove' } },
    ];
    for (const { source, code, mark = source.slice(0, 7), land } of refusals) {
      const inp = inputOf(1, source, { preset: 'flat', size: 16, ...land });
      const result = regional.planRegionalWorld(inp);
      assert.ok(!result.ok, source);
      assert.equal(result.error.code, `world.${code}`, source);
      const marked = inp.source.slice(result.error.span.start.offset);
      assert.ok(marked.startsWith(mark), `${code} marks ${marked.slice(0, 20)}`);
    }
  },
  // Ambience rules warn when no height band or no building can satisfy them.
  () => {
    const heard = (blocks: string) => {
      const result = regional.planRegionalWorld(
        inputOf(
          1,
          `audio = k.calm; ${FLAT_STREET.replace('street = k.dressed', 'street = k.lane')} ${blocks}`,
          { preset: 'cove', size: 16, bare: true },
        ),
      );
      assert.ok(result.ok, result.ok ? '' : result.error.message);
      return result.plan.warnings.map((warning) => warning.message);
    };
    const shelf = 'shelf matches no height in w';
    assert.deepEqual(
      heard('place home { in = core; use = k.hall; count = 1; front = main; }'),
      [shelf],
      'water and houses are there',
    );
    assert.deepEqual(heard(''), ['hearth matches no building in w', shelf]);
  },
];

registerTest(Promise.all(cases.map(async (fn) => fn())));
