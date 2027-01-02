import assert from 'node:assert/strict';
import * as regional from '../../src/compiler/world/regional';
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

const cases: readonly (() => void)[] = [
  () => checkTown(4),
  // A way that has to cross water needs the pier its path permits; the deck shows that surface.
  () => {
    const crossing = () => {
      const res = regional.planRegionalWorld(
        inputOf(1, STRAIT.replace('to = b;', 'to = b; pier = k.coped;'), {
          preset: 'strait',
          size: 64,
          bare: true,
        }),
      );
      assert.ok(res.ok);
      return tilesOf(res.plan).flatMap((tile) => tile.ground);
    };
    const laidOver = crossing();
    assert.deepEqual(crossing(), laidOver);
    const deck = laidOver.filter((cell) => cell.surface === 'bridge');
    assert.ok(deck.length > 0 && deck.every((cell) => cell.paving?.endsWith('coped')), 'no deck');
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
  // Road lights are planned over all streets at once: apart, off the way, never floating, and the
  // same whatever order the source states the streets in.
  () => {
    const plaza = (id: string, x: number, z: number) =>
      `plaza ${id} { in = q; size = (3b, 3b); at = (${x}b, ${z}b); frame = zone; tolerance = 4b; style = k.yard; }`;
    const street = (id: string, from: string, to: string) =>
      `path ${id} { in = q; rank = local; street = k.lit; surface = k.paving; from = ${from}; to = ${to}; }`;
    const zone = `zone q { on = ground; scale = small; density = k.outer; size = (48b, 48b); at = (0b, 0b); frame = terrain; loops = 0; civic = a; walk_width = 2; walk_surface = k.paving; }
      ${plaza('a', -20, 0)} ${plaza('b', 20, 0)} ${plaza('c', 0, -20)} ${plaza('d', 0, 20)}`;
    const streets = [street('ab', 'a', 'b'), street('cd', 'c', 'd')];
    for (const preset of ['flat', 'slope']) {
      const lit = (paths: readonly string[], rural = false) => {
        const input = inputOf(1, `${zone} ${paths.join(' ')}`, { preset, size: 64, bare: true });
        const [kit, ...rest] = input.packs;
        const beam = { ...kit!.content.beam!, ...(rural && { spacing: undefined }) };
        const packs = [{ ...kit!, content: { ...kit!.content, beam } }, ...rest];
        const result = regional.planRegionalWorld({ ...input, packs });
        assert.ok(result.ok, result.ok ? '' : result.error.message);
        const tiles = tilesOf(result.plan);
        const lamps = tiles.flatMap((t) => t.objects).filter(({ id }) => id.startsWith('light:'));
        return { tiles, lamps: lamps.sort((a, b) => (a.id < b.id ? -1 : 1)) };
      };
      const { tiles, lamps } = lit(streets);
      assert.ok(lamps.length >= 4, `${preset}: ${lamps.length} lamps`);
      assert.deepEqual(lit([...streets].reverse()).lamps, lamps, 'the source order moved a lamp');
      // A rural street has the lamps of its junctions and entrances, and none between.
      const ends = lit(streets, true).lamps.map(({ id }) => id);
      assert.ok(ends.length < lamps.length, `${preset}: a long run is not divided`);
      assert.deepEqual(
        ends.filter((id) => !lamps.some((lamp) => lamp.id === id)),
        [],
        'an anchor moved with the spacing',
      );
      const ground = new Map(tiles.flatMap((t) => t.ground).map((c) => [`${c.x},${c.z}`, c]));
      for (const [at, { origin, id }] of lamps.entries()) {
        const under = ground.get(`${origin.x},${origin.z}`);
        const stair = (c: (typeof tiles)[number]['ground'][number] | undefined) =>
          c?.shape === 'stair';
        assert.ok(
          around(origin).every((key) => !stair(ground.get(key))),
          `${id} by a stair`,
        );
        assert.ok(!/street|junction|walk/.test(under?.surface ?? ''), `${id} on the way`);
        const tile = tiles.find(
          ({ terrain: { minX, minZ, tileBlocks } }) =>
            origin.x >= minX &&
            origin.x < minX + tileBlocks &&
            origin.z >= minZ &&
            origin.z < minZ + tileBlocks,
        )!;
        const { minX, minZ, tileBlocks } = tile.terrain;
        const height = tile.heights[(origin.z - minZ) * tileBlocks + origin.x - minX];
        assert.equal(height, origin.y, `${id} floats or is buried`);
        for (const other of lamps.slice(at + 1))
          assert.ok(
            Math.hypot(other.origin.x - origin.x, other.origin.z - origin.z) >= 9,
            `${id} and ${other.id} crowd`,
          );
      }
      const plinths = lamps.filter(({ origin: { x, z } }) =>
        ground.get(`${x},${z}`)?.paving?.endsWith('wall'),
      );
      assert.equal(plinths.length > 0, preset === 'slope', `${preset}: ${plinths.length} plinths`);
    }
  },
  // A lit street over water has a lamp at each end of its deck and none on it.
  () => {
    const over = STRAIT.replace('to = b;', 'to = b; pier = k.coped;').replace('k.lane', 'k.lit');
    const result = regional.planRegionalWorld(
      inputOf(1, over, { preset: 'strait', size: 64, bare: true }),
    );
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    const tiles = tilesOf(result.plan);
    const deck = tiles.flatMap((t) => t.ground).filter((c) => c.surface === 'bridge');
    const lamps = tiles.flatMap((t) => t.objects).filter(({ id }) => id.startsWith('light:'));
    const span = deck.map(({ x }) => x);
    const beyond = (end: number, way: number) =>
      lamps.some(({ origin: { x } }) => (x - end) * way > 0 && (x - end) * way <= 6);
    assert.ok(deck.length > 0 && beyond(Math.min(...span), -1) && beyond(Math.max(...span), 1));
    assert.ok(lamps.every(({ origin }) => !deck.some((c) => c.x === origin.x && c.z === origin.z)));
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
