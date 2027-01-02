import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { worldGenerationFiles } from '../../../asset-build/src/node/regionalBuild';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { WORLD_DELIVERY_MAX_FILE_BYTES } from '../../../library/sdk/spec/worldDelivery';
import { normalizeTerrain, sampleBaseTicks } from '../../src/compiler/world/regions';
import { regionalTile } from '../../src/compiler/world/regional';
import { FieldWork } from '../../src/compiler/world/regional/volume';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { withDelivery } from '../support/regionalfaces';
import { readRegionalWorld } from '../../src/compiler/directory/regionalWorld';
import { openWorld, regionalSource, COAST_TERRAIN } from '../../../sdk/tests/support/regionalworld';
import { decodePrimitive, parseGlb } from '../support/glb';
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
  tileSection,
  hosted,
  listFiles,
} from '../../../sdk/tests/support/regionaldelivery';

/** A publication of a regional world is atomic, and the same input gives the same bytes (#3720). */
const unread = encodeGlbContainer({}, new Uint8Array(0)).subarray(1);
const loseChild = (o: spec.RegionalOutput) => {
  if (o.kind !== 'index') return [o];
  const { level, x, z } = JSON.parse(Buffer.from(o.bytes).toString());
  return level === 0 && x === 0 && z === 0 ? [] : [o];
};
const truncate = (o: spec.RegionalOutput) =>
  o.kind === 'file' && o.path.startsWith('regions/')
    ? [{ ...o, pieces: [o.pieces[0]!.subarray(1), ...o.pieces.slice(1)] }]
    : [o];
const oversize = (o: spec.RegionalOutput) =>
  o.kind === 'file' && o.path === 'scene.json'
    ? [{ ...o, pieces: [...o.pieces, new Uint8Array(WORLD_DELIVERY_MAX_FILE_BYTES)] }]
    : [o];
const cutIndex = (o: spec.RegionalOutput) =>
  o.kind === 'index' && Buffer.from(o.bytes).toString().startsWith('{"tiles":')
    ? [{ ...o, bytes: o.bytes.subarray(0, -1) }]
    : [o];
const writeErr = (o: spec.RegionalOutput) =>
  o.kind === 'file' && o.path.startsWith('regions/')
    ? [o, { kind: 'file' as const, path: 'regions', pieces: [new Uint8Array(1)] }]
    : [o];
type Fault = Partial<{
  change: typeof truncate;
  diesAfter: number;
  cancelAfter: number;
}>;
const CASES: readonly (readonly [string, RegExp, Fault])[] = [
  ['a missing child', /0\/0\/0 is missing|container range/, { change: loseChild }],
  ['a truncated file', /bytes/, { change: truncate }],
  ['a killed worker', /worker died/, { diesAfter: 3 }],
  ['a cancel', /abort/i, { cancelAfter: 8 }],
  ['a write error', /EISDIR/, { change: writeErr }],
  ['an oversized part', /maximum/, { change: oversize }],
  ['a failed finish', /Incomplete regional index line/, { change: cutIndex }],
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
    const presets = (n: number, mask = false) => {
      const ids = Array.from({ length: n }, (_, i) => 'p' + i);
      const sources = ids.map((id, i) => {
        const side = i % 2 ? 8 : -8;
        const ring = `boundary = polygon; boundary_x = [${-side}b, ${side}b, ${side}b]; boundary_z = [${side}b, ${-side}b, ${side}b];`;
        return source
          .replace('alpine', id)
          .replace('k.coast', 'k.' + id)
          .replace('20b, 32b', `${i}b, ${i + 1}b`)
          .replace('}', mask ? ring + ' }' : '}');
      });
      const rows = ids.map(
        (id) =>
          `export terrain ${id} { base = 7m; relief = 0m; sea = 0m; top = ground.GrassTopSurface; }`,
      );
      return readRegionalWorld(
        regionalSource({
          'a/w.ashfox': plain.replace('preview', sources.join(' ') + ' preview'),
          'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${COAST_TERRAIN} ${rows.join(' ')} }`,
        }),
      ).layOut();
    };
    assert.equal(presets(15).terrain.sources?.length, 15);
    assert.throws(() => presets(16), /"p9".*local limit of 16.*\(-8, -8\).*ground, p0, p1/);
    assert.equal(presets(16, true).terrain.sources?.length, 16);
    // Past the 64th declaration, on both sides of the signed tile edges.
    const patches = Array.from({ length: 79 }, (_, i) => ({
      x: (i % 8) * 8 - 32,
      z: Math.floor(i / 8) * 8 - 40,
    }));
    const rows = patches.map(
      ({ x, z }, i) => `terrain p${i} { preset = k.coast; priority = 0;
      at = (${x}m, 4m, ${z}m); frame = world; size = (4m,4m); transition = 0b; }`,
    );
    const many = deliveryWorld(plain.replace('preview', rows.join(' ') + ' preview'), flat).plan;
    const t = normalizeTerrain(many.terrain);
    for (let z = -46; z <= 38; z++)
      for (let x = -36; x <= 30; x++) {
        const inside = patches.filter(
          (p) => x >= p.x - 2 && x < p.x + 2 && z >= p.z - 2 && z < p.z + 2,
        );
        assert.equal(sampleBaseTicks(x, z, 3, t, []), inside.length ? 18 : 14);
      }
    const bank = (tx: number) => regionalTile(many, { tx, tz: 0 });
    assert.deepEqual([bank(0), bank(1)], [bank(1), bank(0)].reverse());
    // A worker receives the plan as a structured clone.
    assert.deepEqual(regionalTile(structuredClone(many), { tx: 0, tz: 0 }), bank(0));
    // The same terrains from two modules, with a volume and a channel axis, give the same tiles.
    const channel = `terrain p0 { preset = k.coast; priority = 0; size = (16m, 16m); frame = world;
      at = (8m, 0m, 8m); profile = canyon; axis_x = [-4b,0b]; axis_z = [-4b,4b]; width = [2b,2b];
      relief = [-6b,-6b]; }`;
    const inline = plain
      .replace(
        'terrain ground {',
        `terrain ground { volume cave { op = subtract; low = (2b,0b,2b); high = (6b,4b,6b); }
        river inlet { axis_x = [38b,90b]; axis_z = [14b,0b]; levels = [7m,4m]; width = 2m; depth = 1m; outlet = sea; }`,
      )
      .replace('preview', [channel, ...rows.slice(1)].join(' ') + ' preview');
    const split = (
      cut: number,
      order = ['a', 'b'],
      edit = (text: string) => text,
      source = inline,
    ) => {
      const found = [...source.matchAll(/terrain (\w+) \{((?:[^{}]|\{[^}]*\})*)\}/g)];
      let world = source;
      const modules = { a: [] as string[], b: [] as string[] };
      found.forEach(([block, name, body], i) => {
        const priority = /priority = \d+;/.exec(body!)?.[0] ?? '';
        const home = i < cut ? 'a' : 'b';
        modules[home].push(`export terrain_source ${name} {${body!.replace(priority, '')}}`);
        world = world.replace(block, `terrain ${name} { source = ${home}.${name}; ${priority} }`);
      });
      const imports = order.map((id) => `import "./${id}.ashfox" as ${id};`).join(' ');
      const module = (id: 'a' | 'b') =>
        edit(`ashfox 1 module ${id} { import "./kit.ashfox" as k; ${modules[id].join(' ')} }`);
      return readRegionalWorld(
        regionalSource({
          'a/w.ashfox': world.replace('seed =', imports + ' seed ='),
          'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${COAST_TERRAIN} }`,
          'a/a.ashfox': module('a'),
          'a/b.ashfox': module('b'),
        }),
      );
    };
    const whole = readRegionalWorld(
      regionalSource({
        'a/w.ashfox': inline,
        'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${COAST_TERRAIN} }`,
      }),
    ).layOut();
    const tilesOf = (plan: typeof whole) =>
      [0, 1].map((tx) => [plan.terrain, regionalTile(plan, { tx, tz: 0 })]);
    const parts = split(20);
    assert.deepEqual(tilesOf(parts.layOut()), tilesOf(whole));
    assert.deepEqual(tilesOf(split(40, ['b', 'a']).layOut()), tilesOf(whole));
    const moved = split(20, ['a', 'b'], (text) => text.replace('[-6b,-6b]', '[-8b,-8b]'));
    assert.notEqual(moved.inputDigest, parts.inputDigest);
    assert.notDeepEqual(tilesOf(moved.layOut()), tilesOf(whole));
    // Sources past index 255 shape their own columns: opposite numbering gives the same ground.
    const wide = Array.from({ length: 300 }, (_, i) => ({
      x: (i % 20) * 8 - 76,
      z: Math.floor(i / 20) * 8 - 56,
    }));
    const [forward, backward] = [(i: number) => 100 + i, (i: number) => 399 - i].map((id) => {
      const list = wide.map(
        ({ x, z }, i) => `terrain p${id(i)} { preset = k.coast; priority = 0;
        at = (${x}m, ${20 + i}m, ${z}m); frame = world; size = (4m,4m); transition = 0b; }`,
      );
      const text = plain.replace('preview', list.join(' ') + ' preview');
      const field = normalizeTerrain(split(151, ['a', 'b'], undefined, text).layOut().terrain);
      return wide.map(({ x, z }) => sampleBaseTicks(x, z, 3, field, []));
    });
    assert.deepEqual(forward, backward);
    // One tick more per source over the relief of the preset.
    assert.ok(forward!.every((height, i) => height - i > 20 && height - i < 37));
    // A column names its surface in eight bits, whatever the number of sources.
    const list = (length: number, row: (i: number) => string) =>
      Array.from({ length }, (_, i) => row(i)).join(' ');
    const paint = (last: number, cover = '') => {
      const skin = (i: number) => `s.s${Math.min(i, last)}`;
      const patch = (i: number) => `terrain p${i} { preset = k.p${i}; priority = 0; frame = world;
        at = (${(i % 8) * 8 - 32}m, 4m, ${Math.floor(i / 8) * 8 - 40}m); size = (4m,4m); }`;
      const preset = (i: number) => `export terrain p${i} { base = 7m; relief = 0m; sea = 0m;
        shore_width = 1m; rock_slope = 50; soil_depth = 1m; top = ${skin(i * 5)}; shore = ${skin(i * 5 + 1)};
        rock = ${skin(i * 5 + 2)}; bed = ${skin(i * 5 + 3)}; soil = ${skin(i * 5 + 4)}; }`;
      const surface = (i: number) =>
        `export surface s${i} { layer a { block = g.GrassTopSurface; weight = 1; } }`;
      const std = 'import "std/world/surface/terrain" as';
      return readRegionalWorld(
        regionalSource({
          'a/w.ashfox': plain
            .replace('terrain ground {', '$& ' + cover)
            .replace('preview', list(52, patch) + ' preview'),
          'a/kit.ashfox': `ashfox 1 module kit { ${std} ground; import "./skin.ashfox" as s; ${COAST_TERRAIN} ${list(52, preset)} }`,
          'a/skin.ashfox': `ashfox 1 module skin { ${std} g; ${list(260, surface)} }`,
        }),
      ).layOut();
    };
    for (const cover of ['', 'cover tint { preset = k.p0; elevation = (0m, 4m); }']) {
      assert.equal(paint(254, cover).surfaces.length, 256);
      assert.throws(() => paint(255, cover), /256 distinct surfaces/);
    }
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
      const heights = (work?: FieldWork) =>
        Array.from({ length: 34 * 66 }, (_, i) =>
          sampleBaseTicks((i % 66) - 33, Math.floor(i / 66) - 17, 3, t, [], 1, work),
        );
      const direct = heights();
      // Work keeps the geology of eroded columns and answers the same.
      assert.deepEqual(
        heights(new FieldWork(plan.terrain, 2 ** 20, ({ budget }) => assert.fail(budget))),
        direct,
      );
      return direct;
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
    // Four leaves round the origin: the smallest world that has a tile seam.
    const small = plain
      .replaceAll('192m', '64m')
      .replace('eye_above = 32m', 'eye_above = 8m')
      .replace('(48m, 30m, 60m)', '(20m, 14m, 20m)');
    const { world: tiny } = deliveryWorld(small, flat);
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
      assert.ok(readdirSync(root).every((e) => !e.startsWith('.staging-')));
    }
    const damaged = join(first.directory, [...tiles.values()][0]!.pack.path);
    const flipped = Buffer.from(readFileSync(damaged));
    flipped[0]! ^= 1;
    writeFileSync(damaged, flipped);
    const repaired = await publishRegional(
      root,
      (async function* () {
        yield* written;
      })(),
    );
    assert.ok(repaired.generation === first.generation && repaired.written === 1);
    const border = 4096;
    const dirs = [border - 1, border, border + 1].map((n) => mkdtempSync(join(root, `c-${n}-`)));
    async function* rechunk(size: number) {
      for await (const o of delivery.writeRegional({ ...tiny, partBytes: border }))
        if (o.kind === 'index') yield o;
        else {
          const pieces: Uint8Array[] = [];
          for (const p of o.pieces)
            for (let at = 0; at < p.length; at += size) pieces.push(p.subarray(at, at + size));
          yield { ...o, pieces };
        }
    }
    for (const [i, size] of [border - 1, border, border + 1].entries())
      await publishRegional(dirs[i]!, rechunk(size), { partBytes: border });
    const base = listFiles(dirs[0]!);
    for (const d of dirs.slice(1)) {
      assert.deepEqual(listFiles(d), base);
      assert.ok(
        base.every((f) => readFileSync(join(d, f)).equals(readFileSync(join(dirs[0]!, f)))),
      );
    }
    dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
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
    // Fifteen equal weights lift the bed by 7.5 ticks. A buried union forces
    // the same surface through explicit runs on both sides of the seam.
    const bandsAtSeam = Array.from(
      { length: 15 },
      (_, i) => `terrain band${i} {
      preset = k.coast; size = (16m,16m); at = (0m,4m,0m); frame = world;
      priority = 0; altitude = (0b,16b); depth = (0b,24b); }`,
    ).join(' ');
    const buried = 'volume bed { op = union; low = (-8b,-1b,-8b); high = (8b,0b,8b); }';
    let generation;
    for (const edit of ['', buried]) {
      const { world } = deliveryWorld(
        small
          .replace('terrain ground {', `terrain ground { ${edit}`)
          .replace('preview', bandsAtSeam + ' preview'),
        flat,
      );
      for (const tx of [-1, 0])
        assert.equal(regionalTile(world.plan, { tx, tz: 0 }).heights[tx ? 63 : 0], 22);
      const output = await publishRegional(root, delivery.writeRegional(world));
      generation ??= output.generation;
      assert.equal(output.generation, generation);
    }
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
    const grass = `export design tuft : crossed_block { base = grass.vegetation; }
      export edge row { at = [verge]; side = both; spacing = (3b, 4b); order = even;
        attach = ground; clear = 0b; item fern { use = tuft; weight = 1; } }
      export surface gravel { decoration { use = tuft; density = 1; }`;
    const planted = (kit: string) =>
      kit
        .replace('module kit {', 'module kit { import "std/world/block/plant" as grass;')
        .replace(/top = ground\.\w+Surface/, 'top = gravel')
        .replace('export surface gravel {', grass);
    const field = 'populate field { in = core; use = k.tuft; count = 5; }';
    const { plan } = deliveryWorld(
      COMPACT.replace('seed = 3', 'seed = 1')
        .replace('k.post;', 'k.tuft;')
        .replace('preview', field + ' preview'),
      planted(KIT).replace('shoulder {', 'edges = row; verge {'),
    );
    const plants = plan.zones[0]!.objects;
    assert.equal(new Set(plants.map((o) => o.blockSymbol)).size, 3);
    assert.ok(plants.every((o) => o.origin.y % 2 === 0));
    const { heights, decorations } = regionalTile(plan, { tx: -1, tz: -1 });
    for (const { cells } of decorations) assert.ok(cells.every((i) => heights[i]! % 2 === 0));
    const grasses = ['short', 'medium', 'tall', 'dry', 'alpine', 'silver'].map((n) => n + '_grass');
    const sown = [...grasses, 'wildflowers', 'flower_border', 'reeds'];
    const beds = sown.map(
      (use, i) => `at g${i} { use = v.${use}; position = (${2 * i}b, 7b, 12b); facing = east; }`,
    );
    const garden = plain
      .replace('import ', 'import "std/world/block/vegetation" as v; import ')
      .replace('preview', beds.join(' ') + ' preview');
    const carved = deliveryWorld(
      garden.replace(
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
      planted(BANDED.replace('relief = 10m', 'relief = 0m').replace(/landform bay [^}]+}/, '')),
    );
    for await (const record of delivery.writeRegional(carved.world)) {
      if (record.kind !== 'index') continue;
      const text = Buffer.from(record.bytes).toString();
      const { layers } = spec.readRegionalHeader(text).arrays.terrain;
      // All but the reeds are tufts whose artwork reaches over at least nine tenths of a card.
      const plants = layers.flatMap(({ cards, plantBounds: b }) =>
        b ? [[cards, b[2] - b[0]]] : [],
      );
      assert.deepEqual(plants.map(([cards]) => cards).sort(), ['pair', ...Array(8).fill('tuft')]);
      assert.ok(plants.every(([cards, width]) => cards === 'pair' || Number(width) >= 0.9 * 128));
      for (const bounds of [
        [6, 61, 6],
        [0, 128, 128],
        [0, 0, 129],
      ]) {
        const header = JSON.parse(text);
        header.arrays.terrain.layers.at(-1).plantBounds = bounds;
        assert.throws(() => spec.readRegionalHeader(JSON.stringify(header)));
      }
      break;
    }
    for (const tx of [0, -1]) {
      const { solids, columns, decorations, heights } = regionalTile(carved.plan, { tx, tz: 0 });
      assert.ok(
        decorations.some(({ block, cells }) => block === 'kit.tuft' && cells.includes(tx ? 63 : 0)),
      );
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
    for (const front of ['front = rear; side = water;', 'front = quay; side = land;'])
      assert.throws(
        () => deliveryWorld(port.replace(named, front), posts),
        /place:raft" with seed 3: no_usable_frontage \(0 of 1 found\)/,
      );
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
      // Beside the shelf nothing moved: the surface is the column and it has no run list.
      const beside = tx === 0 ? 4 : 59;
      assert.deepEqual([a.solids[beside], a.heights[beside]], [undefined, 14]);
      assert.deepEqual(a.solids, b.solids);
      assert.deepEqual(a.columns, b.columns);
      assert.deepEqual(a.decorations, b.decorations);
    }
    // Flush built square centre (#5285): single surface across tile seams, hollow/above/blocked intact.
    const basin = (withBase: boolean) => {
      const cells = Array.from({ length: 81 }, (_, i) => [i % 9, Math.floor(i / 9)] as const)
        .filter(([x, z]) => Math.hypot(x - 4, z - 4) <= 4.2)
        .flatMap(([x, z]) => [
          ...(withBase ? [`set { at = (${x}b,-1b,${z}b); block = stone; }`] : []),
          ...(Math.hypot(x - 4, z - 4) >= 3.2
            ? [`set { at = (${x}b,0b,${z}b); block = rim; }`]
            : []),
        ]);
      return `ashfox 1 structure basin { import "std/structure/block/solids" as s; size = (9b,2b,9b); origin_y = -1b;
        palette { ${withBase ? 'stone = s.block_cobblestone; ' : ''}rim = s.block_stone_bricks; } ${cells.join(' ')} }`;
    };
    const sqWorld = (center: string, size = 15, extra = '') =>
      openWorld({
        'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 1; block = 1m; eye_above = 16m; travel = (48m,48m); projection_scale = 0.25;
          terrain ground { preset = k.flat; size = (32m,32m); }
          zone core { on = ground; scale = small; density = k.c; size = (24b,24b); at = (0b,0b); frame = terrain; loops = 0; civic = sq; walk_width = 2; walk_surface = k.paving; }
          plaza sq { in = core; size = (${size}b,${size}b); at = (0b,0b); frame = zone; tolerance = 0b; style = k.sq; } ${extra}
          preview p { at = (12m,16m,12m); target = (0m,6m,0m); } }`,
        'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; import "std/structure/block/solids" as s;
          export terrain flat { base = 6m; relief = 0m; sea = 0m; top = sward; rock = sward; soil_depth = 1m; rock_slope = 0.4; shore_width = 3b; }
          export surface sward { layer a { block = ground.GrassTopSurface; weight = 1; } }
          export surface paving { layer a { block = s.block_cobblestone; weight = 1; } }
          export curve c { distance = [0b]; cover = [0.2]; between = step; }
          export square sq { field = paving; ${center} }
          export prop basin = "./basin.ashfox"; export prop hollow = "./hollow.ashfox"; export prop post = "./post.ashfox"; }`,
        'a/basin.ashfox': basin(true),
        'a/hollow.ashfox': basin(false),
        'a/post.ashfox':
          'ashfox 1 structure post { import "std/structure/block/solids" as s; size = (1b,1b,1b); palette { p = s.block_oak_planks; } set { at = (0b,0b,0b); block = p; } }',
      });
    const topCells = (bytes: Uint8Array, ox = 0, oy = 0, oz = 0) => {
      const { doc, bin } = parseGlb(bytes);
      const out = new Set<string>();
      for (const n of doc.nodes ?? []) {
        if (n.mesh === undefined) continue;
        for (let pi = 0; pi < (doc.meshes?.[n.mesh]?.primitives.length ?? 0); pi++) {
          const { positions: p, indices: idx, normals: nm } = decodePrimitive(doc, bin, n, pi);
          for (let i = 0; i < idx.length; i += 3) {
            const [a, b, c] = [idx[i]!, idx[i + 1]!, idx[i + 2]!];
            if (nm[a * 3 + 1]! + nm[b * 3 + 1]! + nm[c * 3 + 1]! < 1.5) continue;
            const y = p[a * 3 + 1]! + oy;
            if (Math.abs(p[b * 3 + 1]! + oy - y) > 1e-4 || Math.abs(p[c * 3 + 1]! + oy - y) > 1e-4)
              continue;
            const xs = [p[a * 3]! + ox, p[b * 3]! + ox, p[c * 3]! + ox];
            const zs = [p[a * 3 + 2]! + oz, p[b * 3 + 2]! + oz, p[c * 3 + 2]! + oz];
            const yTick = Math.round(y * 2);
            for (
              let x = Math.floor(Math.min(...xs) + 1e-4);
              x < Math.ceil(Math.max(...xs) - 1e-4);
              x++
            )
              for (
                let z = Math.floor(Math.min(...zs) + 1e-4);
                z < Math.ceil(Math.max(...zs) - 1e-4);
                z++
              )
                out.add(`${x},${z},${yTick}`);
          }
        }
      }
      return out;
    };
    const full = sqWorld('center = basin; bypass = 1b;');
    const laid = full.layOut();
    // Tile seam across (0,0): occupied basin cell (0,0) cut to tick 10; adjacent square corner (4,4) stays uncut at 12.
    const t00 = regionalTile(laid.plan, { tx: 0, tz: 0 });
    assert.equal(t00.solids[0]?.at(-1)?.high, 10);
    assert.deepEqual([t00.solids[4 * 64 + 4], t00.heights[4 * 64 + 4]], [undefined, 12]);
    assert.equal(
      regionalTile(laid.plan, { tx: -1, tz: -1 }).solids[63 * 64 + 63]?.at(-1)?.high,
      10,
    );
    const pub1 = await worldGenerationFiles(full, { jobs: 1 });
    const pub2 = await worldGenerationFiles(sqWorld('center = basin; bypass = 1b;'), { jobs: 1 });
    assert.deepEqual(pub1.files, pub2.files);
    const byPath = new Map(pub1.files.map((f) => [f.path, Buffer.from(f.bytes)]));
    const idxKey = [...byPath.keys()].find((k) => k.endsWith(spec.REGIONAL_INDEX_FILE))!;
    const prefix = idxKey.slice(0, idxKey.length - spec.REGIONAL_INDEX_FILE.length);
    const idx = spec.readRegionalIndex(byPath.get(idxKey)!.toString('utf8'));
    const groundTops = new Set<string>();
    const modelTops = new Set<string>();
    for (const tile of idx.tiles.values()) {
      if (tile.level !== 0) continue;
      const pack = byPath.get(prefix + tile.pack.path)!;
      for (const c of topCells(tileSection(pack, tile, 'mesh'))) groundTops.add(c);
      const placed = tile.sections.placements
        ? (JSON.parse(
            tileSection(pack, tile, 'placements').toString('utf8') || '[]',
          ) as spec.RegionalPlacement[])
        : [];
      for (const p of placed)
        for (const f of idx.header.archetypes[p.archetype]!.fragments?.exterior ?? [])
          for (const c of topCells(byPath.get(prefix + f.file.path)!, p.x, p.y / 2, p.z))
            modelTops.add(c);
    }
    assert.equal([...modelTops].filter((c) => groundTops.has(c)).length, 0);
    assert.ok(modelTops.has('0,0,12') && !groundTops.has('0,0,12') && groundTops.has('4,4,12'));
    // Hollow base and above-ground prop leave ground at (0,0) uncut; blocked centre is refused safely.
    for (const [specStr, sz] of [
      ['center = hollow; bypass = 1b;', 15],
      ['center = post; bypass = 1b;', 15],
    ] as const) {
      const t = regionalTile(sqWorld(specStr, sz).layOut().plan, { tx: 0, tz: 0 });
      assert.deepEqual([t.solids[0], t.heights[0]], [undefined, 12]);
    }
    assert.throws(
      () => sqWorld('center = basin; bypass = 1b;', 9).layOut(),
      /too small for its centre/,
    );
  }),
);
