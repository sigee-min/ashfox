import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { normalizeTerrain, sampleBaseTicks } from '../../src/compiler/world/regions';
import { regionalTile } from '../../src/compiler/world/regional';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { withDelivery } from '../support/regionalfaces';
import { readRegionalWorld } from '../../src/compiler/directory/regionalWorld';
import { regionalSource, STREETS, COAST_TERRAIN } from '../../../sdk/tests/support/regionalworld';
import { registerTest } from '../support/pending';
import {
  BANDED,
  COMPACT,
  KIT,
  deliveryWorld,
  NEAR,
  poolOf,
  readIndex,
  placementsOf,
  hosted,
} from '../../../sdk/tests/support/regionaldelivery';

/** A publication of a regional world is atomic, and the same input gives the same bytes (#3720). */
const unread = encodeGlbContainer({}, new Uint8Array(0)).subarray(1);
const loseChild = (o: spec.RegionalOutput) => {
  if (o.kind !== 'index') return [o];
  const { level, x, z } = JSON.parse(Buffer.from(o.bytes).toString());
  return level === 0 && x === 0 && z === 0 ? [] : [o];
};
const truncate = (o: spec.RegionalOutput) =>
  o.kind === 'file' && o.path.startsWith('regions/') ? [{ ...o, bytes: o.bytes.subarray(1) }] : [o];
type Fault = Partial<{ change: typeof truncate; diesAfter: number; cancelAfter: number }>;
const CASES: readonly (readonly [string, RegExp, Fault])[] = [
  ['a missing child', /0\/0\/0 is missing|container range/, { change: loseChild }],
  ['a truncated file', /bytes/, { change: truncate }],
  ['a killed worker', /worker died/, { diesAfter: 3 }],
  ['a cancel', /abort/i, { cancelAfter: 8 }],
];

registerTest(
  withDelivery(async (root) => {
    const source = `terrain alpine { preset = k.coast; size = (16m, 16m);
      at = (0m, 24m, 0m); frame = world; priority = 0; weight = 3; transition = 6b;
      altitude = (20b, 32b); depth = (0b, 12b); climate = (0, 100); }`;
    const flat = KIT.replace('relief = 10m', 'relief = 0m').replace(/landform bay [^}]+}/, '');
    const plain = NEAR.replace(/zone core[^]*?preview/, 'preview');
    const extent = 'low = (-80b, 20b, -80b); high = (80b, 1600b, 80b);';
    const sweep = `op = subtract; lining = 1b; ${extent} shape = sweep;
      axis_x = [-70b,70b]; axis_z = [-70b,70b]; width = [2b,2b];
      floor = [1200b,1200b]; headroom = [3b,3b];`;
    const bands = (rows: string) =>
      deliveryWorld(plain.replace('192m); }', `192m); ${rows} }`), flat).plan;
    const sparse = bands(`volume ridge { ${sweep} }`);
    assert.equal(sparse.field.top, 2408);
    assert.equal(bands(`volume a { ${sweep} } volume b { ${sweep} }`).field.top, sparse.field.top);
    assert.throws(() => bands(`volume ridge { op = union; ${extent} }`), /span.*budget/);
    const presets = (n: number) => {
      const ids = Array.from({ length: n }, (_, i) => 'p' + i);
      const sources = ids.map((id) => source.replace('alpine', id).replace('k.coast', 'k.' + id));
      const rows = ids.map(
        (id) =>
          `export terrain ${id} { base = 7m; relief = 0m; sea = 0m; top = ground.GrassTopSurface; }`,
      );
      return readRegionalWorld(
        regionalSource({
          'a/w.ashfox': plain.replace('preview', sources.join(' ') + ' preview'),
          'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${COAST_TERRAIN} ${rows.join(' ')} }`,
        }),
      ).intent.terrains.length;
    };
    assert.equal(presets(15), 16);
    assert.throws(() => presets(16), /contributor limit/);
    const section = (erosion: number) => {
      const cut = `terrain layer { preset = k.coast; size = (64m, 32m);
        at = (0m, 0m, 0m); frame = world; priority = 12; erosion = ${erosion}; profile = canyon;
        axis_x = [-8b,-8b,-4b]; axis_z = [-16b,0b,16b];
        width = [8b,8b,8b]; relief = [-20b,-20b,-20b]; }`;
      const { plan } = deliveryWorld(plain.replace('preview', cut + ' preview'), flat);
      if (erosion) {
        const tile = (tx: number) => regionalTile(plan, { tx, tz: 0 });
        const banks = [tile(-1), tile(0)];
        assert.deepEqual(banks, [tile(0), tile(-1)].reverse());
        const caps = banks.flatMap((bank) => bank.solids.filter((row) => row?.length === 2));
        assert.ok(caps.length > 0);
        for (const row of caps) {
          const cap = row![1]!;
          assert.ok(cap.low - row![0]!.high >= 4);
          assert.ok(cap.high - cap.low >= 12 && cap.high - cap.low <= 24);
        }
      }
      const t = normalizeTerrain(plan.terrain);
      return Array.from({ length: 34 * 66 }, (_, i) =>
        sampleBaseTicks((i % 66) - 33, Math.floor(i / 66) - 17, 3, t, []),
      );
    };
    const initial = section(0),
      settled = section(1);
    const delta = settled.map((h, i) => h - initial[i]!);
    assert.equal(
      delta.reduce((a, b) => a + b),
      0,
    );
    assert.ok(delta.some((d) => d < 0) && Math.min(...delta) >= -8);
    assert.ok(delta.some((d, i) => d > 0 && settled[i]! < -20));
    assert.ok(
      settled.every((h, i) => h >= -26 && h <= 14 && ((i % 66 !== 0 && i % 66 !== 65) || h === 14)),
    );
    assert.ok(settled.some((h, i) => h === 14 && settled[i - 1]! <= -22));
    const edge = source.replace('(0m, 24m, 0m)', '(20m, 24m, -20m)');
    const clipped = (ops: string, placeEdge: 'before' | 'after') => {
      const base = NEAR.replace('eye_above = 32m', 'eye_above = 8m')
        .replace('travel = (192m, 192m)', 'travel = (136m, 64m)')
        .replace('size = (192m, 192m)', 'size = (136m, 64m)')
        .replace('(48m, 30m, 60m)', '(20m, 14m, 20m)')
        .replace(
          /; \}\s+zone core[^]*?preview/,
          `; ${ops}
      volume base { op = union; low = (-68b, -35b, -32b); high = (68b, 7b, 32b); } } preview`,
        );
      return deliveryWorld(
        placeEdge === 'before'
          ? base.replace('terrain ground', edge + ' terrain ground')
          : base.replace('preview', edge + ' preview'),
        flat,
      );
    };
    const reset = 'volume east { op = intersection; low = (65b, 50b, 0b); high = (66b, 52b, 1b); }';
    const cut = 'op = intersection; low = (-3b, 50b, 0b); high = (2b, 52b, 1b);';
    // At seed 3 only the two eastern top cells fall below the noise threshold.
    const expected = clipped(
      `${reset}
      volume left { op = union; low = (-2b, 50b, 0b); high = (0b, 52b, 1b); }
      volume right { op = union; low = (0b, 50b, 0b); high = (2b, 51.5b, 1b); }`,
      'before',
    );
    const { world: result } = clipped(
      `
      volume shelf { op = union; low = (-4b, 50b, 0b); high = (67b, 52b, 1b); }
      volume west { ${cut} } volume again { ${cut} } ${reset}
      volume restore { op = union; low = (-2b, 50b, 0b); high = (2b, 52b, 1b); noise = 2b; period = 1b; }`,
      'after',
    );
    // A fault of the bytes is put into those of this publication: the writer does not run again.
    const written: spec.RegionalOutput[] = [];
    async function* kept() {
      for await (const output of delivery.writeRegional(expected.world)) {
        written.push(output);
        yield output;
      }
    }
    const first = await publishRegional(root, kept());
    const { tiles } = readIndex(first.directory);
    assert.ok(new Set([...tiles.values()].map((t) => t.pack.path)).size < tiles.size);
    const { world: tiny } = deliveryWorld(
      plain
        .replaceAll('192m', '64m')
        .replace('eye_above = 32m', 'eye_above = 8m')
        .replace('(48m, 30m, 60m)', '(20m, 14m, 20m)'),
      flat,
    );
    for (const [name, refused, { change, diesAfter, cancelAfter }] of CASES) {
      const cancel = new AbortController();
      async function* outputs() {
        if (change) {
          for (const output of written) yield* change(output);
          return;
        }
        const pool = diesAfter === undefined ? undefined : poolOf(diesAfter);
        let count = 0;
        const fault = { ...tiny, poolOf: pool, signal: cancel.signal };
        for await (const output of delivery.writeRegional(fault)) {
          if ((count += 1) === cancelAfter) cancel.abort();
          yield output;
        }
      }
      await assert.rejects(
        publishRegional(root, outputs(), { signal: cancel.signal }),
        refused,
        name,
      );
      const current = JSON.parse(readFileSync(join(root, 'current.json'), 'utf8'));
      assert.equal(current.generation, first.generation, `${name} moved the current generation`);
    }
    const { world: hallWorld } = deliveryWorld(
      NEAR.replaceAll('192m', '64m')
        .replace('eye_above = 32m', 'eye_above = 24m')
        .replace('count = 4', 'count = 1')
        .replace('(48m, 30m, 60m)', '(20m, 24m, 20m)'),
      flat,
    );
    const files = [{ role: 'exterior.glb', bytes: unread }];
    const text = delivery.writeRegional({ ...hallWorld, archetypeOf: async () => ({ files }) });
    await assert.rejects(publishRegional(root, text), /"kit\.hall" has no exterior\.glb model/);
    for (const tx of [-1, 0, 1]) {
      const { solids, terrain } = regionalTile(result.plan, { tx, tz: 0 });
      solids.forEach((runs, i) => {
        const x = terrain.minX + i;
        assert.deepEqual(
          runs?.filter((r) => r.high > 14),
          i < terrain.tileBlocks && x >= -2 && x < 2 ? [{ low: 100, high: x < 0 ? 104 : 103 }] : [],
        );
      });
    }
    const counted = (given: delivery.RegionalContext) => poolOf(Infinity)(given);
    const again = await publishRegional(
      root,
      delivery.writeRegional({ ...result, poolOf: counted }),
    );
    assert.equal(again.generation, first.generation, 'four workers wrote other bytes');
    assert.equal(again.written, 0, 'an unchanged file was written again');
    // Removing the stream bed at x=63 exposes the lower outlet across the tile edge.
    const reach = 'volume reach { op = subtract; low = (60b, 0b, -2b); high = (97b, 22b, 35b); }';
    const flooded = deliveryWorld(
      plain
        .replaceAll('192m', '640m')
        .replace('seed = 3', 'seed = 417')
        .replace('terrain ground {', `terrain ground { ${reach}`),
      flat.replace('relief = 0m', 'relief = 5m'),
    );
    for (const tx of [0, 1, 1, 0]) {
      const t = regionalTile(flooded.plan, { tx, tz: 0 }).terrain;
      const i = 32 * 64 + (tx ? 0 : 63);
      assert.deepEqual(
        [t.heights[i], t.waterKind[i], t.waterLevelTicks[i], t.waterDistance[i]],
        [0, 1, 14, 0],
      );
    }
    const route = plain.replace(
      'terrain ground {',
      `terrain ground {
      volume west { op = subtract; outward = east; low = (-7b, 1b, -1b); high = (-6b, 4b, 2b); }
      volume east { op = subtract; outward = west; low = (7b, 1b, -1b); high = (8b, 4b, 2b); }
      volume mine { op = subtract; shape = sweep; start = west; end = east;
        low = (-8b, 0b, -2b); high = (8b, 5b, 2b); axis_x = [-6b, 6b]; axis_z = [0b, 0b];
        width = [2b, 2b]; floor = [1b, 1b]; headroom = [3b, 3b]; }`,
    );
    const mine = deliveryWorld(route, flat);
    const second = route
      .slice(route.indexOf('volume mine'), route.indexOf('}', route.indexOf('volume mine')) + 1)
      .replace('mine', 'rival');
    assert.throws(
      () => deliveryWorld(route.replace('preset =', second + ' preset ='), flat),
      /rival.*mine|mine.*rival/,
    );
    for (const tx of [0, -1, -1, 0])
      assert.equal(regionalTile(mine.plan, { tx, tz: 0 }).solids[tx ? 63 : 0]?.[0]?.high, 2);
    for (const [before, after] of [
      ['outward = east', 'outward = west'],
      ['[3b, 3b]', '[1b, 1b]'],
      [
        'preset =',
        'volume seal { op = protect; low = (-1b, 1b, -2b); high = (1b, 4b, 2b); } preset =',
      ],
    ] as const)
      assert.throws(() => deliveryWorld(route.replace(before, after), flat), /mine.*west.*east/);
    const carved = deliveryWorld(
      plain.replace(
        'terrain ground {',
        `terrain ground {
      volume cellar { op = subtract; shape = chamber; low = (-6b, -6b, -5b); high = (6b, -2b, 6b); }
      volume deck { op = union; shape = landing; low = (-2b, -8b, -2b); high = (2b, -5b, 3b); }
      volume pier { op = protect; low = (2b, 1b, 0b); high = (3b, 4b, 1b); }
      volume tunnel { op = subtract; shape = sweep; low = (-16b, 0b, -5b); high = (16b, 8b, 5b);
        axis_x = [-10b, 0b, 10b]; axis_z = [-1b, 0b, 1b]; width = [2b, 3b, 2b];
        floor = [1b, 1b, 1b]; headroom = [3b, 3b, 3b]; }
      volume shaft { op = subtract; shape = shaft; low = (6b, 4b, -1b); high = (9b, 8b, 2b); }`,
      ),
      BANDED.replace('relief = 10m', 'relief = 0m')
        .replace(/landform bay [^}]+}/, '')
        .replace('top = ground.MossSurface', 'top = gravel')
        .replace(
          'export surface gravel {',
          'export surface gravel { decoration { use = post; density = 1; }',
        ),
    );
    for (const tx of [0, -1]) {
      const { solids, columns, decorations, heights } = regionalTile(carved.plan, { tx, tz: 0 });
      assert.deepEqual(solids[tx ? 63 : 0], [
        { low: -18, high: -10 },
        { low: -4, high: 2 },
        { low: 8, high: 14 },
      ]);
      if (!tx) {
        const cover = (i: number) =>
          decorations.some(({ cells }) => cells.includes(i)) && heights[i];
        assert.deepEqual([cover(0), cover(7)], [14, false]);
        assert.equal(columns.surface[12], columns.surface[20]);
        assert.deepEqual(solids[2]?.at(-1), { low: -4, high: 14 });
        assert.deepEqual(solids[7], [{ low: -18, high: 2 }]);
      }
    }
    const posts = flat.replace(
      'export prop post = "./post.ashfox";',
      'export structure post = "./beacon.ashfox" { plinth = 0b; vines = []; }',
    );
    // Keep the full 192 m travel and terrain. These placements need no extra ring beyond 128 m.
    const port = plain
      .replace('projection_scale = 1', 'projection_scale = 0.25')
      .replace(
        'terrain ground {',
        `terrain ground {
      volume ditch { op = subtract; low = (-80b,0b,-44b); high = (80b,10b,-34b); }
      volume pond { op = fill; body = lake; low = (-80b,0b,-44b); high = (80b,4b,-34b); }
      volume cut { op = subtract; low = (-80b,0b,4b); high = (80b,10b,18b); }
      volume pool { op = fill; body = lake; low = (-80b,0b,4b); high = (80b,4b,18b); }`,
      )
      .replace(
        'preview',
        `
      zone core { on = ground; scale = medium; density = k.inner; loops = 0; civic = a; walk_width = 1; walk_surface = k.gravel; }
      plaza a { in = core; size = (5b,5b); frame = zone; at = (-24b,0b); style = k.yard; }
      plaza b { in = core; size = (5b,5b); frame = zone; at = (24b,0b); style = k.yard; }
      plaza c { in = core; size = (5b,5b); frame = zone; at = (-24b,-24b); style = k.yard; }
      plaza d { in = core; size = (5b,5b); frame = zone; at = (24b,-24b); style = k.yard; }
      path quay { in = core; rank = local; street = k.lane; surface = k.gravel; from = a; to = b; }
      path link { in = core; rank = access; street = k.lane; surface = k.gravel; from = a; to = c; }
      path rear { in = core; rank = access; street = k.lane; surface = k.gravel; from = c; to = d; }
      place raft { in = core; use = k.post; count = 1; support = water; front = quay; side = water; }
      preview`,
      );
    const named = 'front = quay; side = water;';
    for (const front of ['front = rear; side = water;', 'front = quay; side = land;']) {
      for (const suffix of ['', '\n'])
        assert.throws(
          () => deliveryWorld(port.replace(named, front) + suffix, posts),
          /place:raft" with seed 3: no_usable_frontage \(0 of 1 found\)/,
        );
    }
    const west = (dir: string) =>
      placementsOf(dir, readIndex(dir).tiles.get(spec.regionalTileKey(0, -1, 0))!);
    for (const [front, x] of [
      [named, -20],
      ['front = a;', -26],
      ['', -24],
    ] as const) {
      const { plan, world } = deliveryWorld(port.replace(named, front), posts);
      const [raft] = regionalTile(plan, { tx: -1, tz: 0 }).structures;
      assert.deepEqual([raft!.origin, raft!.rotation, raft!.doors], [{ x, y: 8, z: 4 }, 2, []]);
      if (front !== named) continue;
      const { directory } = await publishRegional(root, delivery.writeRegional(world));
      const [spot] = west(directory);
      assert.deepEqual([spot!.x, spot!.y, spot!.z, spot!.turn], [x + 0.5, 8, 4.5, 2]);
    }
    const centre = COMPACT.replace(/zone core[^]*?preview/, 'preview');
    const yard = `zone yard { on = terrain; scale = small; density = k.inner; size = (40b,40b); }
      place house { in = yard; use = k.hall; count = 1; at = (0b,1b,0b); search = (-2b,2b); }`;
    const pit = 'volume pit { op = subtract; low = (1b,-3b,1b); high = (14b,4b,13b); }';
    const place = (turn: number, body = yard, cut = pit, gap = '') =>
      readRegionalWorld(
        regionalSource({
          'a/w.ashfox': centre
            .replace('seed =', 'import "./court.ashfox" as c; seed =')
            .replace(
              'terrain ground {',
              `terrain ground { district plot { use = c.bank; origin = (0b,7b,0b); turn = ${turn}; }`,
            ),
          'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${COAST_TERRAIN.replace('relief = 10m', 'relief = 0m').replace(/landform bay [^}]+}/, '')} ${STREETS}
        export structure hall = "./hall.ashfox" { plinth = 0b; vines = []; } }`,
          'a/court.ashfox': `ashfox 1 module court { import "./kit.ashfox" as k; export district bank { ${cut} ${body} } }`,
          'a/hall.ashfox': `ashfox 1 structure hall { import "std/structure/block/solids" as s;
        size = (15b,6b,13b); origin_y = -3b; palette { p = s.block_oak_planks; }
        box { from = (1b,-3b,1b); to = (13b,-3b,12b); block = p; }
        ${gap} box { from = (1b,-2b,1b); to = (1b,2b,1b); block = p; }
        box { from = (0b,3b,0b); to = (14b,3b,12b); block = p; } }`,
        }),
      ).layOut().zones[0]!.structures[0]!.binding;
    for (const turn of [0, 1, 2, 3]) {
      const b = place(turn);
      assert.ok(b.mode === 'contact');
      assert.equal(b.contacts.length, 156);
      const fixed = place(turn, 'at home { use = k.hall; position = (0b,0b,0b); facing = south; }');
      assert.deepEqual(fixed.mode === 'contact' && fixed.contacts, b.contacts);
    }
    const hole = 'volume hole { op = subtract; low = (2b,-5b,2b); high = (3b,-2b,3b); }';
    assert.throws(() => place(0, yard, pit + hole), /supported transform/);
    const lake = 'volume pool { op = fill; body = lake; low = (1b,-5b,1b); high = (14b,0b,13b); }';
    const wet = pit.replace('-3b', '-5b').replace('pit', 'bed') + lake;
    const mixed = pit + wet.replaceAll('14b', '8b');
    for (const support of ['shore', 'water']) {
      const body = yard.replace('search =', `support = ${support}; search =`);
      place(0, body, support === 'shore' ? mixed : wet);
      assert.throws(() => place(0, body, support === 'shore' ? wet : mixed), /supported transform/);
    }
    const gap = 'carve { from = (2b,-3b,1b); to = (12b,-3b,12b); }';
    const shore = yard.replace('search =', 'support = shore; search =');
    const stream =
      'volume water { op = fill; body = river; low = (2b,-3b,1b); high = (13b,-1b,13b); }';
    const bridge = place(0, shore, pit + stream, gap);
    assert.equal(bridge.mode === 'contact' && bridge.contacts.length, 24);
    assert.throws(() => place(0, shore, pit, gap), /supported transform/);
    // The lid and pools straddle tile seams within the four central leaves.
    const stacked = centre
      .replace(
        'terrain ground {',
        'terrain ground { volume lid { op = union; low = (-17b, 14b, -1b); high = (-15b, 16b, 1b); }',
      )
      .replace(
        'preview',
        `
      zone stack { on = ground; scale = small; density = k.inner; }
      place foot { in = stack; use = k.post; count = 1; at = (-16b, 7b, 0b); }
      place cap { in = stack; use = k.post; count = 1; at = (-16b, 9b, 0b); owner = foot; turn = 1; }
      place drop { in = stack; use = k.post; count = 1; at = (-16b, 12b, 0b); mount = ceiling; }
      preview`,
      );
    for (const [from, to] of [
      ['7b, 0b);', '8b, 0b);'],
      ['7b, 0b);', '7b, 0b); owner = cap;'],
      ['mount = ceiling', 'mount = floating; clearance = 1b'],
    ] as const)
      assert.throws(
        () => deliveryWorld(stacked.replace(from, to), posts),
        /supported transform|cyclic support/,
      );
    const publishStack = (source: string, parallel = false) => {
      const tier = source === pools ? 'mobile' : 'ultra';
      const { world } = deliveryWorld(
        source.replace('seed =', 'quality = k.view; seed ='),
        posts.replace(
          'export terrain',
          `export design view : quality_profile { base = ${tier}; } export terrain`,
        ),
      );
      const output = delivery.writeRegional(
        parallel ? { ...world, poolOf: poolOf(Infinity) } : world,
      );
      return publishRegional(root, output);
    };
    const pools = centre.replace(
      'terrain ground {',
      `terrain vent { preset = k.coast; size = (16m, 16m); frame = world; at = (0m, 0m, 0m); priority = 0; weight = 3;
        volume fall { op = fill; body = waterfall; preset = magma; material = campfire; low = (-1b, 8b, 0b); high = (1b, 14b, 1b); }
      }
      terrain ground {
      volume vault { op = subtract; low = (-2b, 1b, 0b); high = (2b, 5b, 2b); }
      volume lower { op = fill; body = lake; low = (-2b, 1b, 0b); high = (2b, 3b, 2b); }
      volume upper { op = fill; body = lake; low = (-2b, 7b, 0b); high = (2b, 8b, 2b); }
      volume fall { op = fill; body = waterfall; outlet = upper; effect = heat; low = (-1b, 8b, 0b); high = (1b, 14b, 1b); }`,
    );
    for (const outlet of ['open', 'missing', 'lower', 'fall'])
      assert.throws(() =>
        deliveryWorld(pools.replace('outlet = upper', 'outlet = ' + outlet), posts),
      );
    const { directory } = await publishStack(pools);
    const scene = spec.readRegionalScene(
      readFileSync(join(directory, readIndex(directory).header.scene.path)),
    );
    assert.ok(
      scene.water.some((w) => w.preset === 'magma' && w.minSurfaceAlpha === 1 && w.emission[0] > 0),
    );
    await hosted(root, 'media');
    const firstStack = await publishStack(stacked);
    assert.equal((await publishStack(stacked, true)).generation, firstStack.generation);
    const cap = (dir: string) => west(dir).find((p) => p.turn === 1)!;
    const fixed = cap(firstStack.directory);
    await hosted(root, 'contact');
    const exact = stacked.replace(
      /place cap [^}]+}/,
      'at cap { use = k.post; position = (-16b, 9b, 0b); facing = east; mount = floating; }',
    );
    const free = await publishStack(exact);
    assert.equal((await publishStack(exact, true)).generation, free.generation);
    await hosted(root, 'floating');
    assert.equal(fixed.support.mode, 'contact');
    const suspended = cap(free.directory);
    assert.deepEqual(suspended, { ...fixed, id: suspended.id, support: { mode: 'floating' } });
    const before = deliveryWorld(plain.replace('terrain ground', source + ' terrain ground'), flat);
    const after = deliveryWorld(plain.replace('preview', source + ' preview'), flat);
    for (const tx of [0, -1]) {
      const a = regionalTile(before.plan, { tx, tz: 0 });
      const b = regionalTile(after.plan, { tx, tz: 0 });
      assert.deepEqual(a.solids[tx === 0 ? 0 : 63], [
        { low: -18, high: 14 },
        { low: 40, high: 50 },
      ]);
      assert.deepEqual(a.solids[tx === 0 ? 4 : 59], [{ low: -18, high: 14 }]);
      assert.deepEqual(a.solids, b.solids);
      assert.deepEqual(a.columns, b.columns);
      assert.deepEqual(a.decorations, b.decorations);
    }
  }),
);

registerTest(
  withDelivery(async (root) => {
    const volume = 'op = subtract; shape = sweep; width = [2b, 2b]; headroom = [6b, 6b];';
    const bank = `export district bank { volume channel { ${volume} low = (-8b, 1b, -2b); high = (8b, 10b, 2b);
      axis_x = [-6b, 6b]; axis_z = [0b, 0b]; floor = [1b, 2b]; } }`;
    const level = (s: string) =>
      s.replace('relief = 10m', 'relief = 0m').replace(/landform bay [^}]+}/, '');
    const kit = level(KIT).replace('export terrain', bank + ' export terrain');
    const publish = async (body: string) => {
      const ops = `terrain ground {
        volume rise { op = union; low = (-4b, 6b, -8b); high = (4b, 8b, 8b); }
        ${body}
        volume lake { op = fill; body = lake; low = (-2b, 2b, -8b); high = (2b, 6b, 8b); }`;
      const source = COMPACT.replace('terrain ground {', ops);
      return (await publishRegional(root, delivery.writeRegional(deliveryWorld(source, kit).world)))
        .generation;
    };
    assert.equal(
      await publish('district quay { use = k.bank; origin = (0b, 1b, 0b); turn = 1; }'),
      await publish(`volume quay__channel { ${volume} low = (-2b, 2b, -8b); high = (2b, 11b, 8b);
      axis_x = [0b, 0b]; axis_z = [6b, -6b]; floor = [2b, 3b]; }`),
    );
    const layout = (size: string, flat = '') => {
      const source = regionalSource({
        'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; import "./court.ashfox" as c;
          seed = 1; block = 1m; eye_above = 40m; travel = (128m, 128m); projection_scale = 1;
          terrain ground { preset = k.coast; size = (512m, 512m);
          ${flat ? '' : 'district west { use = c.bank; origin = (-8b, 1b, 0b); turn = 1; }'} } ${flat} }`,
        'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${level(COAST_TERRAIN)} ${STREETS} }`,
        'a/court.ashfox': `ashfox 1 module court { import "./kit.ashfox" as k; export district bank {
          zone base { on = terrain; scale = small; density = k.inner; civic = a; at = (3b, 5b); frame = terrain; ${size} }
          plaza a { in = base; size = (7b, 7b); at = (1b, 10b); frame = zone; style = k.yard; } } }`,
      });
      return readRegionalWorld(source).layOut().zones[0]!;
    };
    const expected = layout(
      '',
      `
      zone west__base { on = ground; scale = small; density = k.inner; civic = west__a;
        at = (-3b, -3b); frame = terrain; }
      plaza west__a { in = west__base; size = (7b, 7b); at = (10b, -2b); frame = zone; style = k.yard; }`,
    );
    assert.deepEqual(expected.bounds, { minX: -256, minZ: -256, maxX: 252, maxZ: 252 });
    for (const size of ['', 'size = (512b, 512b);']) assert.deepEqual(layout(size), expected);
    for (const w of [7, 8]) {
      const picture = (turn: number) => {
        const source = regionalSource({
          'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; import "./court.ashfox" as c;
          seed = 1; block = 1m; eye_above = 40m; travel = (128m, 128m); projection_scale = 1;
          terrain ground { preset = k.coast; size = (128m, 128m);
            district test { use = c.bank; origin = (-20b, 7b, -20b); turn = ${turn}; } } }`,
          'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
          ${level(COAST_TERRAIN)} ${STREETS.replace('bend = 5b', 'bend = 1b')}
          export structure porch = "./porch.ashfox" { plinth = 0b; vines = []; } }`,
          'a/porch.ashfox': `ashfox 1 structure porch { import "std/structure/block/solids" as s;
          size = (${w}b, 1b, 7b); palette { deck = s.block_oak_planks; }
          box { from = (0b, 0b, 0b); to = (${w - 1}b, 0b, 6b); block = deck; } }`,
          'a/court.ashfox': `ashfox 1 module court { import "./kit.ashfox" as k;
          import "std/world/prop/countryside" as p; export district bank {
            volume seat { op = subtract; low = (0b, -1b, 0b); high = (${w}b, 5b, 7b); }
            zone park { on = terrain; scale = small; density = k.inner; size = (${32 + w}b, 40b);
              civic = a; loops = 0; walk_width = 2; walk_surface = k.gravel; }
            plaza a { in = park; size = (7b, 7b); at = (-9b, -12b); frame = zone; style = k.yard; }
            plaza b { in = park; size = (7b, 7b); at = (-9b, 12b); frame = zone; style = k.yard; }
            path lane { in = park; rank = local; street = k.lane; surface = k.gravel; from = a; to = b; }
            place deck { in = park; use = k.porch; count = 1; at = (0b, -1b, 0b); }
            populate plants { along = lane; use = p.tuft; spacing = 1b; } } }`,
        });
        const zone = readRegionalWorld(source).layOut().zones[0]!;
        const cell = (x: number, z: number) => {
          for (let n = turn; n > 0; n--) [x, z] = [2 * -20 - 1 - z, x];
          return x + ',' + z;
        };
        const lot = zone.structures[0]!.lot;
        const cells = zone.ground.map((g) => g.surface + ':' + cell(g.x, g.z));
        for (const { origin } of zone.objects) cells.push('plant:' + cell(origin.x, origin.z));
        for (let x = lot.minX; x <= lot.maxX; x++)
          for (let z = lot.minZ; z <= lot.maxZ; z++) cells.push('deck:' + cell(x, z));
        return cells.sort();
      };
      const initial = picture(0);
      for (const turn of [1, 2, 3]) assert.deepEqual(picture(turn), initial);
    }
  }),
);
