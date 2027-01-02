import { installTestPoseModule } from '../support/pose';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { mock } from 'node:test';
import * as THREE from 'three';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { checkWorldFiles } from '../../../asset-build/src/bundle/regional/files';
import { loadVoxelModule } from '../../../asset-build/src/bundle/sdk';
import { createDiskCache } from '../../../asset-build/src/node/diskCache';
import { checkWorld, worldGenerationFiles } from '../../../asset-build/src/node/regionalBuild';
import { openVoxelWorld } from '../../../library/sdk/three/core/voxel/operations';
import { regionalModel } from '../../../asset-build/src/node/regionalArchetype';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { readSpatial } from '../../../library/sdk/spec/spatial';
import { createRegionalBricks } from '../../../library/sdk/three/core/regionalBricks';
import {
  openRegionalSource,
  regionalPlacements,
} from '../../../library/sdk/three/core/regionalSource';
import { createRegionalStream } from '../../../library/sdk/three/core/regionalStream';
import { createRegionalTileReader } from '../../../library/sdk/three/core/regionalTile';
import { RegionalSpatial } from '../../../library/sdk/three/core/spatial/regional';
import { SpatialWorld } from '../../../library/sdk/three/core/spatial/world';
import { Interactions } from '../../../library/sdk/three/examples/gameplay/interact';
import { openWorkspace } from '../../../engine-core/src/compiler/directory/packWorkspace';
import { exteriorSampler, normalizeTerrain } from '../../../engine-core/src/compiler/world/regions';
import { sampleBaseTicks } from '../../../engine-core/src/compiler/world/regions/catchment';
import { regionalFacts } from '../../../engine-core/src/export/regionalFacts';
import * as delivery from '../../../engine-core/src/export/targets/gltf/world/regional';
import * as compiler from '../../../engine-core/src/exports/regional';
import { createRecordScope } from '../../../engine-core/src/project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../../engine-core/src/project/stdlib/resolve';
import { registerTest } from '../../../engine-core/tests/support/pending';
import {
  access,
  BANDED,
  COMPACT,
  COMPACT_KIT,
  deliveryWorld,
  gridOf,
  hosted,
  KIT,
  MAST_LAMPS,
  post,
  propCache,
  scope,
  structureOf,
} from '../support/regionaldelivery';
import { insides, withDelivery } from '../../../engine-core/tests/support/regionalfaces';
import { openWorld, regionalSource, STREETS } from '../support/regionalworld';

/** What a regional world delivers, and how the runtime reads and streams it (#3720). */
// Every block is drawn, also one tagged for interiors such as the lantern on this post.
const { bounds: lit, fragments: outdoors } = structureOf('a/beacon.ashfox');
assert.equal(lit.max[1] - lit.min[1], 2);
assert.ok(!outdoors.some((f) => f.role === 'interior'), 'a lamp out of doors loads as an inside');

const readBack = async (root: string): Promise<void> => {
  installTestPoseModule();
  let flip = false;
  for (const ranges of [true, false]) {
    let stall = 0;
    let cancelled = 0;
    let rejectCleanup!: () => void;
    const cleanup = new Promise<void>((_, reject) => (rejectCleanup = reject));
    const replies: (Response | Promise<Response>)[] = [];
    let reload = false;
    const stalled = (status: number) =>
      new Response(
        new ReadableStream({
          start: (c) => c.enqueue(Uint8Array.of(1)),
          cancel: () => (++cancelled === 1 ? Promise.reject() : cleanup),
        }),
        { status },
      );
    let reads = 0;
    const fetchFn = (async (url: string, init?: RequestInit) => {
      reads++;
      if (replies.length) return replies.shift()!;
      if (stall) return stalled(stall);
      const file = readFileSync(join(root, url));
      const range = new Headers(init?.headers).get('Range')?.match(/(\d+)-(\d+)/);
      const body = range && ranges ? file.subarray(Number(range[1]), Number(range[2]) + 1) : file;
      if (init?.cache === 'reload') reload = false;
      if (flip || reload) body[0]! ^= 1;
      return new Response(body, { status: body === file ? 200 : 206 });
    }) as typeof fetch;
    const source = await openRegionalSource('current.json', { fetchFn });
    const shared = [...source.index.tiles.values()].find((t) => t.placements)!;
    const [owner, second, next] = [
      new AbortController(),
      new AbortController(),
      new AbortController(),
    ] as const;
    const cache = source.residency;
    const normal = cache.limit;
    const rows = await regionalPlacements(source, shared, owner.signal);
    const charge = cache.bytes;
    cache.resize(charge - 1);
    assert.equal(await regionalPlacements(source, shared, second.signal), rows);
    owner.abort();
    assert.equal(cache.bytes, charge);
    second.abort();
    assert.equal(cache.bytes, 0);
    await assert.rejects(regionalPlacements(source, shared, next.signal), /budget/);
    cache.resize(charge);
    assert.deepEqual(await regionalPlacements(source, shared, next.signal), rows);
    next.abort();
    cache.resize(normal);
    const bricks = [...source.index.tiles.values()].find((t) => t.voxels?.packs[0])!.voxels!;
    for (const asked of [1, 0]) {
      const before = reads;
      await source.voxelRanges(bricks, new Set([0, 1]), new AbortController().signal);
      assert.equal(reads - before, asked, 'a held brick is read again');
    }
    const scene = spec.readRegionalScene(await source.file(source.index.header.scene));
    if (ranges) {
      const readPlanet = (planet: typeof scene.atmosphere.planet) => {
        const atmosphere = { ...scene.atmosphere, planet };
        return spec.readRegionalScene(Buffer.from(JSON.stringify({ ...scene, atmosphere })))
          .atmosphere.planet;
      };
      const { planet } = scene.atmosphere;
      for (const field of ['sunRadiusRad', 'refractionRad'] as const) {
        assert.throws(() => readPlanet({ ...planet, [field]: 1.57079632 }), new RegExp(field));
        assert.equal(readPlanet({ ...planet, [field]: 1.5707963 })[field], 1.5707963);
      }
      const thinShell = { ...planet, radiusKm: 0.01, atmosphereRadiusKm: 0.23 };
      for (const ozonePeakKm of [0.21999998, 0.22]) {
        const profile = { ...thinShell, ozonePeakKm };
        assert.deepEqual(readPlanet(profile), profile);
      }
      assert.throws(() => readPlanet({ ...thinShell, ozonePeakKm: 0.22000002 }), /planet/);
      const smallPlanet = { ...planet, radiusKm: 0.03125, ozonePeakKm: 0.1 };
      for (const atmosphereRadiusKm of [0.23124999, 0.23125])
        assert.throws(() => readPlanet({ ...smallPlanet, atmosphereRadiusKm }), /planet/);
      assert.equal(
        readPlanet({ ...smallPlanet, atmosphereRadiusKm: 0.23125002 }).atmosphereRadiusKm,
        0.23125002,
      );
    }
    const spatial = new RegionalSpatial(source, 'w', scene.water.length);
    const ground = {
      origin: [-0.5, 100, -0.5],
      probe: { kind: 'point' },
      path: { kind: 'ground', travel: 200 },
      limit: 4,
    } as const;
    const capped = new SpatialWorld(spatial.revision, 1, 64, { call: 2, frame: 2, contacts: 1 });
    assert.equal(capped.query(ground).status, 'unknown');
    assert.equal(capped.query(ground).status, 'truncated');
    assert.equal(spatial.query(ground).status, 'unknown');
    const departing = new AbortController();
    const neighbour = spatial.load(0, -1, departing.signal);
    const staying = spatial.load(-1, -1);
    departing.abort();
    await assert.rejects(neighbour);
    await staying;
    const support = spatial.query(ground);
    assert.equal(support.status, 'hit');
    assert.equal(support.hits[0]!.surface, 6);
    const homes = [];
    let chests = 0;
    for (const tile of source.index.tiles.values()) {
      if (tile.level || !tile.placements) continue;
      const rows = await regionalPlacements(source, tile, new AbortController().signal);
      for (const row of rows) {
        const { id } = source.index.header.archetypes[row.archetype]!;
        if (id === 'kit.hall') homes.push(row);
        if (id === 'kit.chest') chests++;
      }
    }
    assert.equal(chests, 1);
    const [home] = homes;
    const generation = spatial.revision.generation;
    const hall = source.index.header.archetypes[home!.archetype]!;
    const file = hall.files.find((f) => f.role === 'spatial.json')!;
    const exported = await source.file(file);
    const {
      ports: [port],
      sockets,
    } = readSpatial(exported);
    assert.deepEqual(sockets, []);
    assert.deepEqual(
      [port!.id, port!.schema, port!.position, port!.normal],
      ['entrance', 'std.entry', [0, 1, 3.5], 'south'],
    );
    const actor = { id: 'viewer', generation },
      target = { id: 'token', generation };
    const use = new Interactions(),
      world = { spatial };
    const command = { actor, target, expectedRevision: 0, action: 'use', sequence: 1 } as const;
    const peerActor = { ...actor, id: 'peer' };
    const inspect = { ...command, actor: peerActor, action: 'inspect' } as const;
    const view = {
      actor,
      eye: ground.origin,
      forward: [0, -1, 0],
      reach: 3,
      minCosine: 0.9,
    } as const;
    const input = {
      tick: 1,
      views: [view, { ...view, actor: peerActor }],
      targets: [{ target, prompt: 'Take', point: [-0.5, 99, -0.5], exclusive: true }],
      commands: [inspect, inspect, command, command, { ...command, actor: peerActor, sequence: 2 }],
      permit: () => true,
    } as const;
    const result = use.step(world, input)!;
    assert.deepEqual(
      result.results.map((r) => r.status),
      ['accepted', 'stale', 'accepted', 'stale', 'stale'],
    );
    assert.equal(use.step(world, { ...input, tick: 2, targets: [] })!.focus[0]!.phase, 'exit');
    const beforeReload = reads;
    await spatial.load(-1, -1);
    assert.equal(reads, beforeReload);
    const held = spatial.pin();
    spatial.evict(-1, -1);
    assert.equal(held.query(ground).status, 'hit');
    assert.equal(spatial.query(ground).status, 'unknown');
    held.release();
    assert.throws(() => held.query(ground));
    const pending = spatial.load(-1, -1);
    spatial.dispose();
    await assert.rejects(pending);
    assert.equal(spatial.resident, 0);
    const reader = await openRegionalSource('current.json', { fetchFn }, 'directory');
    const ring = await reader.ring([0, 0, 0]);
    assert.ok(ring.tiles.size);
    for (const [key, tile] of ring.tiles) assert.deepEqual(tile, source.index.tiles.get(key));
    for (const [i, kind] of ring.archetypes)
      assert.deepEqual(kind, source.index.header.archetypes[i]);
    assert.ok([...ring.refs.keys()].every((path) => !path.includes('interior')));
    flip = true;
    await assert.rejects(reader.ring([0, 0, 0]), /index.jsonl/);
    flip = false;
    const shell = hall.fragments!.interior[0]!.file;
    const inside = new Set([source.index.header.archetypes.indexOf(hall)]);
    const room = await reader.ring([home!.x, home!.y / 2, home!.z], { inside });
    assert.ok(room.refs.has(shell.path) && room.furniture.size);
    if (ranges) {
      const [tile] = source.index.tiles.values();
      const disjoint = ({ sections }: spec.RegionalTileRecord) => {
        const names = Object.keys(sections).sort(
          (a, b) => sections[a]!.offset - sections[b]!.offset,
        );
        return [names[0]!, names.at(-1)!];
      };
      const split = { ...shell, parts: [shell.sha256, shell.sha256] };
      for (const signal of [undefined, new AbortController().signal]) {
        for (const parts of [true, false]) {
          const sibling = stalled(206);
          replies.push(sibling, new Response(null, { status: 503 }));
          const failed = parts
            ? source.file(split, signal)
            : source.sections(tile!, disjoint(tile!), signal);
          reload = true;
          const unrelated = source.file(shell, signal);
          await assert.rejects(failed, /HTTP 503/);
          assert.equal((await unrelated).length, shell.bytes);
          assert.ok(!reload);
          assert.deepEqual([cancelled, sibling.body!.locked], [1, false]);
          if (signal) assert.equal(getEventListeners(signal, 'abort').length, 0);
          cancelled = 0;
        }
      }
      const { host, bounds } = await streamed(source.index);
      stall = 503;
      await assert.rejects(openRegionalSource('current.json', { fetchFn }), /HTTP 503/);
      assert.equal(cancelled, 1);
      stall = 0;
      const load = async (tile: spec.RegionalTileRecord, signal: AbortSignal) =>
        source.sections(tile, replies.length ? disjoint(tile) : ['mesh'], signal);
      let single = createRegionalStream(source.index, { ...host, load }, bounds);
      const rank = () => 0;
      await single.settle(rank);
      const roots = single.shown();
      let deliver!: (response: Response) => void;
      replies.push(
        new Promise<Response>((resolve) => (deliver = resolve)),
        new Response(null, { status: 503 }),
      );
      single.retarget([0, 0], 999);
      single.step(rank);
      await new Promise((done) => setImmediate(done));
      assert.equal(single.stats().failed, 1);
      for (const dispose of [false, true]) {
        if (dispose) {
          single.dispose();
          single = createRegionalStream(source.index, { ...host, load }, bounds);
          await single.settle(rank);
        }
        stall = 206;
        single.retarget([0, 0], 999);
        single.step(rank);
        await new Promise((done) => setImmediate(done));
        if (!dispose) {
          deliver(stalled(206));
          await new Promise((done) => setImmediate(done));
          assert.equal(cancelled, 2);
          assert.deepEqual(single.shown(), roots);
        }
        assert.deepEqual(
          [single.stats().loading, single.stats().requestBytes],
          [1, bounds.requestBytes],
        );
        if (dispose) single.dispose();
        else {
          single.retarget([5000, 0], 3);
          single.step(rank);
        }
        await new Promise((done) => setImmediate(done));
        const { loading, requestBytes, failed, lastError } = single.stats();
        assert.deepEqual([failed, lastError], [0, null]);
        assert.deepEqual([loading, requestBytes], [0, 0]);
        stall = 0;
        if (!dispose) {
          assert.deepEqual(single.shown(), roots);
          single.retarget([0, 0], 3);
          await single.settle(rank);
          assert.ok(single.shown().length > roots.length);
        }
      }
      rejectCleanup();
      assert.equal(cancelled, 4);
    }
    const cancel = new AbortController();
    cancel.abort();
    await assert.rejects(source.file(shell, cancel.signal), { name: 'AbortError' });
    assert.equal((await source.file(shell)).length, shell.bytes);
    for (const tile of source.index.tiles.values()) {
      await source.sections(tile, Object.keys(tile.sections));
    }
    if (ranges) {
      assert.deepEqual(hall.interior!.rooms, gridOf('a/kiln.ashfox').roomRecords);
      assert.ok(
        hall.lights!.some((l) => l.room && hall.interior!.rooms.some((r) => r.id === l.room)),
      );
      const tileReader = createRegionalTileReader(source, 1);
      const groundTile = [...source.index.tiles.values()].find(
        (t) => t.sections.height && t.sections.nav,
      )!;
      const { height, nav, decoration, ...mesh } = groundTile.sections;
      const read = (sections: typeof mesh) =>
        tileReader.read({ ...groundTile, sections }, new AbortController().signal);
      const bare = await read(mesh);
      const terrainMeshes = bare.meshes.filter(
        (part) => (part.material as THREE.Material).userData.ashfoxArray === 'terrain',
      );
      assert.equal(
        terrainMeshes.reduce((n, part) => n + part.geometry.index!.count, 0),
        groundTile.deckIndices,
      );
      assert.ok(bare.bytes > 0 && !bare.height);
      const other = [...source.index.tiles.values()].find((t) => t !== groundTile)!;
      const beside = await tileReader.read(other, new AbortController().signal);
      for (const { material } of [...bare.meshes, ...beside.meshes]) {
        const { ashfoxArray } = (material as THREE.Material).userData;
        const same = material === terrainMeshes[0]!.material;
        assert.equal(same, ashfoxArray === 'terrain', 'tiles share equal surfaces');
      }
      const walk = await read({ ...mesh, nav: nav! });
      assert.equal(walk.bytes - bare.bytes, nav!.length);
      const full = await read(groundTile.sections);
      assert.equal(full.bytes - walk.bytes, full.height!.byteLength);
      const bytes = (await source.sections(groundTile, ['mesh'])).get('mesh')!;
      const lost: (() => void)[] = [];
      const failures: string[] = [];
      const previous = globalThis.Worker;
      let stopped = 0;
      class InterruptedWorker {
        onerror!: (event: { message: string }) => void;
        postMessage(data: unknown, transfer: Transferable[]) {
          structuredClone(data, { transfer });
          const message = 'lost ' + lost.length;
          lost.push(() => this.onerror({ message }));
        }
        terminate() {
          stopped++;
        }
      }
      const stop = new AbortController();
      const attempt = (signal?: AbortSignal) =>
        tileReader.loader.read(bytes, signal).catch((e) => failures.push(e.message));
      try {
        Object.defineProperty(navigator, 'hardwareConcurrency', { value: 2, configurable: true });
        Reflect.set(globalThis, 'Worker', InterruptedWorker);
        const both = Promise.all([attempt(), attempt(), attempt(stop.signal)]);
        await new Promise((done) => setImmediate(done));
        assert.equal(lost.length, 2);
        lost[1]!();
        await new Promise((done) => setImmediate(done));
        assert.equal(failures.length, 0);
        stop.abort();
        lost[0]!();
        await both;
        assert.deepEqual(failures, [stop.signal.reason.message, 'lost 0', 'lost 1']);
        const interrupted = new AbortController();
        const reading = attempt(interrupted.signal);
        await new Promise((done) => setImmediate(done));
        interrupted.abort();
        await reading;
        assert.equal(stopped, 3);
      } finally {
        Reflect.deleteProperty(navigator, 'hardwareConcurrency');
        if (previous) Reflect.set(globalThis, 'Worker', previous);
        else Reflect.deleteProperty(globalThis, 'Worker');
      }
      assert.equal((await read(mesh)).bytes, bare.bytes);
      tileReader.dispose();
      // Water that names a body the scene does not have is refused by name.
      await assert.rejects(async () => {
        const { read } = createRegionalTileReader(source, 0);
        for (const tile of source.index.tiles.values())
          await read(tile, new AbortController().signal);
      }, /Regional tile_[0-9_-]+: water body 0, the scene has 0/);
    }
    flip = true;
    await assert.rejects(source.file(shell), /not the bytes/);
    const [first] = source.index.tiles.values();
    await assert.rejects(source.sections(first!, ['mesh']), /not the bytes/, 'a changed byte');
    flip = false;
  }
};

const streamed = async (index: spec.RegionalIndex) => {
  const drawn = new Set<spec.RegionalTileRecord>();
  let [loads, clock] = [0, 0];
  const asked: string[] = [];
  const lit = new Set<string>();
  const source = { index, sections: async () => (asked.push('bricks'), new Map()) };
  const bricks = createRegionalBricks(
    source as never,
    new THREE.Group(),
    () => ({ onChunkCommit: (c) => lit.add(c.key), onChunkUnload: (key) => lit.delete(key) }),
    (error) => assert.fail(String(error)),
  );
  // Bricks that wait from the first step on.
  bricks.sync([...index.tiles.values()].filter((tile) => tile.sections.gi).slice(0, 1));
  const host = {
    behind: bricks.next,
    requestBytes: () => 1,
    load: async (tile: spec.RegionalTileRecord) =>
      asked.push('tile') && (loads += 1) % 3 ? tile : assert.fail('lost'),
    residentBytes: () => 1,
    mount: (tile: spec.RegionalTileRecord) => tile,
    show: (tile: spec.RegionalTileRecord, on: boolean) => void drawn[on ? 'add' : 'delete'](tile),
    release: (tile: spec.RegionalTileRecord) => assert.ok(!drawn.has(tile), 'released in view'),
  };
  const room = 2 * index.tiles.size;
  const bounds = { requests: 2, requestBytes: 1, uploads: 1, uploadBytes: 1, residentBytes: room };
  const silent = { ...host, behind: undefined, show: () => {}, release: () => {} };
  const failures: string[] = [];
  const misses = new Map<spec.RegionalTileRecord, number>();
  const retry = createRegionalStream(
    index,
    {
      ...silent,
      failed: (_, reason) => failures.push(reason),
      load: async (tile) => {
        if (!clock && misses.size < 2) misses.set(tile, misses.size);
        const id = misses.get(tile);
        if (id !== undefined && clock < (id ? 1000 : 3000)) throw new Error('tile ' + id);
        return tile;
      },
    },
    bounds,
    () => clock,
  );
  const rank = () => 0;
  for (const [time, count, reason] of [
    [0, 2, 'tile 1'],
    [1000, 1, 'tile 0'],
    [3000, 0, null],
  ] as const) {
    clock = time;
    await retry.settle(rank);
    bounds.residentBytes = room - count;
    retry.refreshBudget();
    const { failed, lastError } = retry.stats();
    assert.deepEqual([failed, lastError], [count, reason]);
  }
  assert.deepEqual(failures, ['tile 0', 'tile 1', 'tile 0']);
  retry.dispose();
  const stream = createRegionalStream(index, host, bounds, () => (clock += 1000));
  const finest = [...index.tiles.values()].filter((tile) => tile.level === 0);
  for (const x of [0, -96, 96, 5000, 0]) {
    const reach = x === 0 ? 999 : 3;
    stream.retarget([x, 0], reach);
    for (let frame = 0; frame < room; frame += 1) {
      stream.step(() => 0);
      for (const tile of drawn) assert.equal(tile.wayEdgeErrorBlocks, 0, 'unproven way on screen');
      for (const { x: tx, z } of drawn.size > 0 ? finest : []) {
        const over = [...drawn].filter((t) => t.x === tx >> t.level && t.z === z >> t.level);
        assert.equal(over.length, 1, `${tx}/${z} is drawn ${over.length} times`);
      }
      await new Promise((done) => setImmediate(done));
    }
    const shown = [...drawn].map((t) => spec.regionalTileKey(t.level, t.x, t.z)).sort();
    assert.deepEqual(shown, spec.selectRegionalTiles(index, [x, 0], reach).sort(), `eye ${x}`);
    bricks.sync(stream.shown());
    await stream.settle(() => 0);
    const gi = shown.filter((key) => index.tiles.get(key)!.sections.gi);
    assert.deepEqual([...lit].sort(), gi, `bricks at ${x}`);
  }
  const cut = (x: number) => spec.selectRegionalTiles(index, [x, 0], 100).length;
  let edge = 1;
  while (cut(edge) >= cut(edge - 1)) edge += 1;
  for (const x of [edge - 1, edge]) {
    stream.retarget([x, 0], 100);
    await stream.settle(() => 0);
    assert.equal(drawn.size, cut(edge - 1), 'a step crossed the border twice');
  }
  assert.ok(asked.indexOf('bricks') >= index.header.roots.length, 'bricks went before tiles');
  return { host: silent, bounds };
};

/** A visitor starts at an authored view, else on a street into the first plaza, else nowhere. */
const startViews = (authored: spec.RegionalScene['start']) => {
  assert.deepEqual(authored.position, [16, 30, 16]);
  assert.deepEqual(authored.target, [0, 10, 0]);
  const bare = COMPACT.replace(/  preview gate[^}]*}/g, '');
  assert.throws(() => deliveryWorld(bare, COMPACT_KIT), /No start view/);
  const square = bare
    .replace('loops = 0;', 'loops = 0; civic = square;')
    .replace(
      '  path main',
      '  plaza square { in = core; size = (12b, 12b); style = k.yard; }\n  path main',
    );
  const source = square.replace('seed =', 'quality = k.dusk; seed =');
  const profile =
    'export design dusk : quality_profile { base = high; gi = balanced; bloom_energy = 0; clear_air = 2m; art_policy = warning; }';
  const kit = COMPACT_KIT.replace('export terrain', profile + ' export terrain');
  const { quality, artDirection } = deliveryWorld(source, kit).scene.file;
  assert.equal(artDirection.atmosphere.clearAirM, 2);
  assert.deepEqual([quality.post, quality.gi, quality.bloom.energy], ['high', 'balanced', 0]);
  assert.match(quality.warnings[0]!, /clearAirM/);
  assert.throws(() => deliveryWorld(source, kit.replace('warning', 'error')), /clearAirM/);
  const { scene, plan } = deliveryWorld(square, COMPACT_KIT);
  const { start } = scene.file;
  const cellAt = ([x, , z]: readonly number[]) =>
    plan.zones[0]!.ground.find((cell) => cell.x === x! - 0.5 && cell.z === z! - 0.5)!;
  const [eye, middle] = [cellAt(start.position), cellAt(start.target)];
  assert.deepEqual([eye.surface, middle.surface], ['street', 'plaza']);
  assert.equal(start.position[1], eye.y / 2 + 1.6);
};

const run = async (root: string): Promise<void> => {
  const chestPath = 'std/asset/furniture/spruce_chest';
  const file = virtualLibraryLogicalPath(chestPath);
  const crates = 'populate crates { along = main; use = k.chest; count = 1; }';
  const kit = BANDED.replace(
    'at = (90m, 0m); radius = 100m;',
    'at = (36m, 0m); radius = 28m;',
  ).replace('export prop', `export prop chest = "${chestPath}"; export prop`);
  const village = COMPACT.replace('projection_scale = 0.25', 'projection_scale = 0.5').replace(
    'preview gate',
    crates + ' preview gate',
  );
  const crate = openWorkspace(
    regionalSource({ 'a/kit.ashfox': kit, 'a/w.ashfox': village }),
  ).compile(file);
  assert.equal(crate.kind, 'model');
  const { input, plan, scene, world } = deliveryWorld(village, kit, (path) =>
    path === file ? crate.product.model : post,
  );
  const archetypeOf = (id: string) =>
    id === 'kit.chest' ? regionalModel(propCache, crate, false) : world.archetypeOf(id);
  // One module may hold records beside exports of files, with or without a body.
  assert.equal(createRecordScope(['a/kit.ashfox'], () => KIT).records.all('surface').length, 1);
  // A lamp out of doors stays where it burns, however many share its bin.
  const masts = (file: string) => gridOf(file === 'a/kiln.ashfox' ? 'a/mast.ashfox' : file);
  const sources = { scope, read: access.read, gridOf };
  const mast = delivery.resolveRegionalScene(input, plan, { ...sources, gridOf: masts });
  const heights = mast.designs.get('kit.hall')!.lights!.map(({ position }) => position[1]);
  assert.deepEqual(
    heights.sort((a, b) => a - b),
    MAST_LAMPS.map((y) => y + 0.5),
    'outside lamps',
  );
  // A stated water setting overrides the preset of the body; an unstated one leaves it.
  const clear = { ...input, water: { clarity: 0.2, flowSpeed: 2 } };
  const resolved = delivery.resolveRegionalScene(clear, plan, sources);
  const [[preset], [set]] = [scene.file.water, resolved.file.water];
  assert.deepEqual(
    [set!.clarity, set!.flowSpeedMps, set!.waveClock, set!.foamStrength],
    [0.2, preset!.flowSpeedMps * 2, 2, preset!.foamStrength],
  );
  const calm = { ...input, water: { flowSpeed: 0 } };
  const [still] = delivery.resolveRegionalScene(calm, plan, sources).file.water;
  assert.deepEqual([still!.flowSpeedMps, still!.waveClock, preset!.waveClock], [0, 0, undefined]);
  startViews(scene.file.start);
  const refusal = (edit: object, fogDensity = 0) => {
    const atmosphere = { ...scene.file.atmosphere, fogDensity };
    const seen = { ...scene, file: { ...scene.file, atmosphere } };
    const asked = { ...input, intent: { ...input.intent, ...edit } };
    return delivery.coverageRefusal(asked, plan, seen)?.message;
  };
  assert.equal(refusal({}), undefined, 'a covered clear world is refused');
  assert.match(refusal({ eye_above: undefined })!, /has no haze and declares no coverage/);
  assert.match(refusal({ eye_above: undefined }, 1e-4)!, /haze never hides the ground/);
  // The reader states a length in millimetres.
  assert.match(refusal({ eye_above: 4000 })!, /Preview "gate" stands .* over eye_above = 4m/);
  const first = await publishRegional(root, compiler.writeRegional({ ...world, archetypeOf }));
  const text = readFileSync(join(first.directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  const { header, tiles: kept } = spec.readRegionalIndex(text);
  const hall = header.archetypes.find((a) => a.id === 'kit.hall')!;
  const inside = hall.interior!;
  const reject = (record: object, wrong: unknown, path: RegExp) => {
    const line = JSON.stringify(header, (_, value) => (value === record ? wrong : value));
    assert.throws(() => spec.readRegionalHeader(line), path);
  };
  for (const authoredLayers of [['terrain'], ['bad-name'], ['a', 'a'], ['z', 'a']])
    reject(header, { ...header, authoredLayers }, /authoredLayers/);
  const face = hall.fragments!.exterior[0]!;
  reject(face, { ...face, max: face.min }, /fragment/i);
  reject(hall.fragments!, { ...hall.fragments, exterior: [face, face] }, /fragment/i);
  reject(face, { ...face, trim: -1 }, /trim|fragment/i);
  const light = header.archetypes.find((a) => a.id === 'fireplace')!.lights![0]!;
  assert.equal(light.radius, 15);
  assert.equal(light.intensity, 16);
  assert.equal(light.position[1], 13 / 16);
  const member = light.members[0]!;
  const local = hall.targets!.find((t) => t.faces.length)!;
  reject(member, { ...member, target: member.target + 1 }, /invalid light member/);
  reject(light, { ...light, members: [member, member] }, /invalid light member/);
  reject(local, { ...local, faces: [[0, 0, 1, 3]] }, /triangle range/);
  const overlap = [
    [0, 0, 0, 6],
    [0, 0, 3, 3],
  ];
  reject(local, { ...local, faces: overlap }, /unordered/);
  const badJoint = { ...hall, targets: [{ ...local, joints: [0], faces: [], exclude: [] }] };
  assert.throws(
    () => spec.checkRegionalGeometry(badJoint, local.role === 'interior', {}, local.fragment),
    /joint/,
  );
  const lamps = hall.lights!.filter((l) => l.room && l.id.startsWith('light_'));
  assert.equal(lamps.length, 8);
  const cells = lamps.flatMap((l) => l.members);
  const ids = cells.map((m) => m.id).sort();
  assert.equal(new Set(ids).size, 18);
  const total = lamps.reduce((n, l) => n + l.intensity, 0);
  assert.ok(Math.abs(total - cells.length * 1.2) < 1e-9);
  const group = lamps.find((l) => l.members.length > 1)!;
  assert.deepEqual(group.position, [7, 2.25, 5]);
  assert.deepEqual(
    group.members.map((m) => m.id),
    ids.slice(7),
  );
  // Exposed quads after contacts are cut away. The core emits through four sides.
  const core = 4;
  const cage = 9 + 4 * 4 + 12 + 8 + 9 + 14; // Base, posts, lid, two cap steps and handle.
  const floorRow = 1 - (gridOf('a/kiln.ashfox').originY ?? 0);
  for (const member of cells) {
    const { faces, exclude } = hall.targets![member.target]!;
    // The floor hides the base underside. Stacked lamps leave a gap above each handle.
    const covered = Number(member.id.split('_')[2]) === floorRow ? 1 : 0;
    const owner = !group.members.includes(member) || member.id === 'light_7_5_5';
    assert.deepEqual(
      [faces, exclude].map((rs) => rs.reduce((n, r) => n + r[3], 0)),
      [core * 6, owner ? (core + cage - covered) * 6 : 0],
      member.id,
    );
  }
  for (const interior of [
    undefined,
    { ...inside, rooms: [] },
    { ...inside, rooms: [...inside.rooms, ...inside.rooms] },
    { ...inside, shell: false },
  ])
    reject(inside, interior, /kit.hall/);
  const [lower, upper] = inside.rooms;
  const door = upper!.openings[0]!;
  reject(door, { ...door, treads: [] }, /unexpected stair/);
  for (const [record, key, path] of [
    [upper!.slab, 'owner', /^Error: Regional index: .*\.slab/],
    [lower!.ceiling[0]!, 'owner', /^Error: Regional index: .*\.ceiling\[0\]/],
    [lower!.walls[0]!, 'side', /^Error: Regional index: .*\.walls\[0\]/],
  ] as const) {
    reject(record, null, path);
    reject(record, { ...record, extra: true }, path);
    reject(record, { ...record, [key]: undefined }, path);
    reject(record, { ...record, box: [0] }, path);
  }
  // The roots of the ring are too coarse to keep a roof: the extent tops out with the finest tiles.
  const { extent } = regionalFacts((path) => readFileSync(join(root, path)));
  const rootTick = Math.max(
    ...header.roots.map(
      ([x, z]) => kept.get(spec.regionalTileKey(header.rootLevel, x, z))!.maxTick,
    ),
  );
  assert.ok(extent.max[1] > rootTick * 0.5 * header.blockMeters, 'the roots set the top');
  const [terrain, far] = [normalizeTerrain(plan.terrain), 4096];
  const { ground: sample } = exteriorSampler(terrain, plan.summary, plan.exterior!.rivers);
  const at = (n: number, g = sample(far, far, Math.ceil(2 ** n / 2), 0, 2 ** n)) =>
    g.heights.filter((_, i) => !g.waterKind[i]);
  const own = (_: number, i: number) =>
    sampleBaseTicks(far + (i % 64), far + (i >> 6), plan.summary.seed, terrain, []);
  const fine = at(0);
  assert.deepEqual(fine, fine.map(own), 'the finest ring ground lost an octave');
  const relief = [6, 7].map((n) => new Set(at(n)).size > 1);
  assert.deepEqual(relief, [true, false], 'octaves of a coarse ring tile');
  for (const model of insides(first.directory, header))
    assert.ok(model.files.some((f) => f.role === 'exterior.glb'));
  await readBack(root);
  const { add } = THREE.Group.prototype;
  const [used, held] = [new Set<THREE.Material>(), new Set<THREE.Material>()];
  mock.method(THREE.Group.prototype, 'add', function (this: THREE.Group, ...parts: THREE.Mesh[]) {
    for (const { material } of this.name.startsWith('tile_') ? parts : []) {
      const shared = material as THREE.Material;
      if (!used.has(shared)) shared.addEventListener('dispose', () => held.delete(shared));
      used.add(shared);
      held.add(shared);
    }
    return add.apply(this, parts);
  });
  await hosted(root);
  mock.restoreAll();
  assert.ok(used.size && !held.size, 'a released world keeps a tile material');
};

type Bed = readonly [palette: string, floor: string, body: string, imports?: string];
const openRegion = async (read: (path: string) => BodyInit, region: readonly [number, number]) => {
  const web = await openVoxelWorld('current.json', 'w', loadVoxelModule(), {
    fetchFn: async (url) => new Response(read(String(url))),
  });
  assert.equal(await web.pinSet().keep_loaded([[...region]]), 'ready');
  return web;
};
const crownWorld = (beds: Readonly<Record<string, Bed>>, size = 80, ids = Object.keys(beds)) =>
  openWorld({
    'a/kit.ashfox': `ashfox 1 module kit { export design px : surface_texture { size = 16px; seed = 1; ramp = [#606060, #808080]; layers = [{ kernel = fbm; scale = 4; }]; roughness = { base = 0.9; }; } export design grit : surface { tiles = [grit]; texture = px; flags = { natural = true; }; } export surface gravel { layer a { block = grit; weight = 1; } }
      export terrain flat { base = 8m; relief = 0m; sea = 0m; top = grit; soil = grit; soil_depth = 2m; } ${STREETS} export prop p = "std/asset/furniture/oak_chair"; ${ids.map((id) => `export structure ${id} = "./${id}.ashfox" { plinth = 0b; vines = []; }`).join(' ')} }`,
    'a/plants.ashfox': `ashfox 1 module plants { export design Sprout : block { form = boxes; surface = leaf_shrub; minecraft = "short_grass"; tags = [foliage]; boxes = [ { from = (4,0,4); to = (12,8,12); } ]; }
      export design Bush : block { form = foliage; surface = leaf_shrub; minecraft = "azalea_leaves"; tags = [foliage]; layer = cutout; } export design Lamp : block { form = full; surface = stone_bricks; minecraft = "stone_bricks"; layer = emissive; emissive = { kind = lantern; intensity = 1; color = (1,1,1); radius = 1m; }; } }`,
    ...Object.fromEntries(
      Object.entries(beds).map(([id, [palette, floor, body, imports = '']]) => [
        `a/${id}.ashfox`,
        `ashfox 1 structure ${id} { import "std/structure/block/solids" as solids; import "./plants.ashfox" as plants; ${imports} enclosure = open; size = (20b, 10b, 16b); palette { ${palette} } floor grade { at = 0b; height = 3b; room path { kind = courtyard; from = (3b, 0b); size = (3b, 16b); floor = ${floor}; } } ${body} }`,
      ]),
    ),
    'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as kit; seed = 7; block = 1m; eye_above = 12m; travel = (${size}m, ${size}m); projection_scale = 0.25; terrain ground { preset = kit.flat; size = (${size}m, ${size}m); } zone meadow { on = ground; scale = medium; density = kit.inner; walk_width = 2; walk_surface = kit.gravel; size = (${size}b, ${size}b); at = (0b, 0b); frame = terrain; loops = 0; }
      path lane { in = meadow; rank = local; street = kit.lane; surface = kit.gravel; } populate p { along = lane; use = kit.p; count = 1; } ${ids.map((id) => `place ${id} { in = meadow; use = kit.${id}; count = 1; }`).join(' ')} preview start { at = (0m, 16m, 20m); target = (0m, 8m, 0m); } }`,
  });
// #5127: two open tiles share one closed tile; 1022 two-faced lit cells plus a pair fill 2048 slots.
// #5116: mounts of one model under different palette keys keep their own collision.
const checkCrowns = async (): Promise<void> => {
  const cache = createDiskCache('.', 'memory', { noCache: true });
  const box = (block: string, from: string, to: string) =>
    `box { from = (${from}); to = (${to}); block = ${block}; }`;
  const set = (block: string, ...xs: number[]) =>
    xs.map((x) => box(block, `${x}b, 1b, 7b`, `${x}b, 1b, 7b`)).join('');
  const bed = (first: string, second: string): Bed => [
    'turf = solids.block_grass_block; bush = plants.Bush; sprout = plants.Sprout;',
    'turf',
    box('turf', '0b, 0b, 0b', '19b, 0b, 15b') + set(first, 1, 2, 17) + set(second, 15, 16),
  ];
  const wall = (x: number) => box('lamp', `${x}b, 1b, 0b`, `${x}b, 8b, 15b`);
  const lit = (last: string): Bed => [
    'paving = solids.block_stone_bricks; bush = plants.Bush; lamp = plants.Lamp;',
    'paving',
    box('paving', '0b, 0b, 0b', '19b, 0b, 15b') +
      box('bush', '1b, 1b, 7b', '1b, 1b, 7b') +
      [0, 2, 4, 6, 8, 10, 12].map(wall).join(' ') +
      box('lamp', '14b, 1b, 0b', '14b, 8b, 14b') +
      box('lamp', '14b, 1b, 15b', last),
  ];
  const part = (from: string, to: string) => `box { from = (${from}); to = (${to}); }`;
  const low = part('-0.5b,0b,-0.5b', '0.5b,0.25b,0.5b');
  const post =
    part('-0.125b,0b,-0.125b', '0.125b,2b,0.125b') +
    part('-0.5b,0b,-0.5b', '-0.375b,0.125b,-0.375b') +
    part('0.375b,1.75b,0.375b', '0.5b,2b,0.5b');
  const collisions = `collision bare { mode = exclude; } collision blend { mode = exclude; }
      collision low { mode = proxy; ${low} } collision again { mode = proxy; ${low} }
      collision post { mode = proxy; ${post} }
      collision turned { mode = proxy; ${part('0.25b,0b,-0.5b', '1b,0.25b,-0.25b')} }`;
  // key, cell, then [x, z, top of the solid there] from the middle of the cell floor
  const mounts = [
    ['plain', 2, 3, [0, 0, 0.5], [0, 0.3125, 1.0625]],
    ['bare', 5, 3, [0, 0, 0], [0, 0.3125, 0]],
    ['low', 8, 3, [0, 0, 0.25], [0, 0.3125, 0.25]],
    ['again', 11, 3, [0, 0, 0.25]],
    ['post', 14, 3, [0, 0, 2], [0, 0.3125, 0], [-0.44, -0.44, 0.125]],
    ['turned', 17, 3, [0, 0, 0], [0.375, 0.75, 0.25], [0.75, -0.375, 0]],
    ['plain', 2, 11, [0, 0, 0.5]],
    ['low', 5, 11, [0, 0, 0.25]],
    ['blend', 8, 11, [0, 0, 0]],
  ] as const;
  const seats = 'plain bare low again post'
    .split(' ')
    .map((k) => `${k} = asset(chair, oak_planks);`);
  const palette = `${seats.join(' ')} turned = asset(chair, oak_stairs(facing = east));
      blend = mix(oak_planks, stone_bricks); bush = plants.Bush; turf = solids.block_grass_block;`;
  const cells = mounts.map(([key, x, z]) => `set { at = (${x}b,1b,${z}b); block = ${key}; }`);
  const planting = `${collisions} box { from = (0b,0b,0b); to = (19b,0b,15b); block = turf; }
      set { at = (19b,1b,15b); block = bush; } ${cells.join(' ')}`;
  const planted: Bed = [
    palette,
    'turf',
    planting,
    'import "std/asset/furniture/oak_chair" as chair;',
  ];
  const beds = crownWorld({
    a: bed('sprout', 'bush'),
    b: bed('bush', 'sprout'),
    full: lit('14b, 6b, 15b'),
    planter: planted,
  });
  await checkWorld(beds, { cache });
  const { files } = await worldGenerationFiles(beds, { jobs: 1 });
  assert.deepEqual((await worldGenerationFiles(beds, { jobs: 1 })).files, files);
  const read = (path: string) => Buffer.from(files.find((f) => f.path.endsWith(path))!.bytes);
  const { header, tiles } = spec.readRegionalIndex(read(spec.REGIONAL_INDEX_FILE).toString());
  for (const id of ['kit.a', 'kit.b']) {
    const { materials, bricks, packs } = header.archetypes.find((a) => a.id === id)!.voxels!;
    const slices = packs.flatMap(({ file, ranges }) =>
      ranges.map((r) => read(file.path).subarray(r.offset, r.offset + r.length)),
    );
    const [openLayers, closedLayers] = [new Set<unknown>(), new Set<unknown>()];
    for (const { palette } of bricks) {
      const bytes = slices[palette]!;
      let at = 1 + 4 * bytes[0]!;
      const word = () => bytes.readUInt16LE((at += 2) - 2);
      const wide = () => bytes.readUInt32LE((at += 4) - 4);
      const faces = Array.from({ length: word() }, () => [wide(), wide(), wide()] as const);
      for (let state = word(); state > 0; state--) {
        at += 8;
        for (let box = bytes[at++]!; box > 0; box--) {
          at += 6;
          for (let side = 0; side < 6; side++) {
            const slot = word();
            const [material, uv, rule] = faces[slot]!;
            const open = materials[material!]!;
            if (open.block === 'structure:grass_block') {
              // Grass on top, soil below, and sides that turn to soil under another block.
              const face = ['GrassTopSurface', 'DirtSurface', 'GrassSideSurface'];
              const shown = side === 3 ? 0 : side === 2 ? 1 : 2;
              assert.deepEqual([open.surface, uv], [face[shown], shown === 2 ? 2 : 0]);
            }
            if (!open.block.includes('Bush')) {
              assert.equal(rule, 0);
              continue;
            }
            const [closedMaterial, closedUv, closedRule] = faces[slot + 1]!;
            const closed = materials[closedMaterial!]!;
            assert.deepEqual([closed.block, closed.surface], [open.block, open.surface]);
            assert.deepEqual([rule, closedUv, closedRule], [1, uv, 0]);
            openLayers.add(open.layer);
            closedLayers.add(closed.layer);
          }
        }
      }
    }
    assert.deepEqual([openLayers.size, closedLayers.size], [2, 1]);
  }
  const over = crownWorld({ full: lit('14b, 7b, 15b') }, 48);
  const refused = /kit\.full brick 0,0,0 exceeds .* 2050 faces/;
  await assert.rejects(checkWorld(over, { cache }), refused);
  await assert.rejects(worldGenerationFiles(over, { jobs: 1 }), refused);
  const paths = files.map((f) => f.path);
  checkWorldFiles(paths, read);
  const index = paths.find((path) => path.endsWith(spec.REGIONAL_INDEX_FILE))!;
  const planter = header.archetypes.findIndex(({ id }) => id === 'kit.planter');
  const { originY, blocks } = header.archetypes[planter]!.voxels!;
  const placed = [...tiles.values()]
    .flatMap(({ level, pack, sections: { placements: at } }) => {
      if (level || !at) return [];
      const rows = read(posix.join(posix.dirname(index), pack.path));
      return JSON.parse(rows.subarray(at.offset, at.offset + at.length).toString());
    })
    .find((p: spec.RegionalPlacement) => p.archetype === planter)!;
  const region: [number, number] = [
    Math.floor(placed.x / header.tileBlocks),
    Math.floor(placed.z / header.tileBlocks),
  ];
  const at = (x: number, z: number, up: number): [number, number, number] => {
    let [u, v] = [x - 0.5, z - 0.5]; // the anchor is the middle of the first cell
    for (let turn = 0; turn < placed.turn; turn++) [u, v] = [-v, u];
    return [placed.x + u, placed.y / 2 + originY! + 1 + up, placed.z + v];
  };
  // The movement sweep of the installed server, straight down from above each sample.
  type Web = Awaited<ReturnType<typeof openRegion>>;
  const top = ({ runtime }: Web, x: number, z: number) =>
    runtime.trace(at(x, z, 2.5), undefined, [0, -2.5, 0], 1)
      ? +(2.5 - runtime.output[4]! * 2.5).toFixed(4)
      : 0;
  const tops = (web: Web) =>
    mounts.flatMap(([, x, z, ...samples]) =>
      samples.map(([dx, dz]) => top(web, x + 0.5 + dx, z + 0.5 + dz)),
    );
  const [web, reloaded] = [await openRegion(read, region), await openRegion(read, region)];
  const solid = mounts.flatMap(([, , , ...samples]) => samples.map((s) => s[2]));
  assert.deepEqual(tops(web), solid);
  const variants = header.archetypes.filter((a) => a.proxy);
  assert.deepEqual([variants.length, blocks!.length], [4, 5]);
  const chair = header.archetypes.find(({ id }) => id === 'oak_chair')!;
  assert.equal(new Set([...variants, chair].map((a) => JSON.stringify(a.files))).size, 1);
  // A placed variant stays itself through an edit and a saved reload.
  const picked = web.operations.pick(at(8.5, 3.5, 1), [0, -1, 0])!;
  const [x, y, z] = picked.cell;
  const edit = [{ ...picked, cell: [x, y + 2, z] as const }];
  assert.ok(!('failure' in web.operations.submit(web.spatial.revision, edit)));
  assert.equal(top(web, 8.5, 3.5), 2.25);
  const saved = web.operations.save();
  assert.ok(!('failure' in reloaded.operations.submit(reloaded.spatial.revision, saved)));
  assert.deepEqual(tops(reloaded), tops(web));
  [web, reloaded].forEach((w) => w.dispose());
};

/** An edit beside a filled foundation course leaves its materials, also after a saved reload. */
const checkFilledCourse = async (): Promise<void> => {
  const slope = openWorld({
    'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 3; block = 1m; eye_above = 16m; travel = (96m, 96m); projection_scale = 0.05; terrain ground { preset = k.coast; size = (96m, 96m); } zone core { on = ground; scale = medium; density = k.inner; loops = 0; walk_width = 2; walk_surface = k.gravel; } path main { in = core; rank = local; street = k.lane; surface = k.gravel; } place homes { in = core; use = k.hall; count = 2; front = main; } preview gate { at = (16m, 24m, 16m); target = (0m, 10m, 0m); } }`,
    'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; export terrain coast { base = 20m; relief = 28m; sea = 0m; top = ground.GrassTopSurface; rock = ground.AlpineRockSurface; rock_slope = 0.5; soil = ground.DirtSurface; soil_depth = 1m; } export surface gravel { layer a { block = ground.BeachSandSurface; weight = 1; } } export structure hall = "./house.ashfox" { plinth = 6b; foundation = gravel; vines = []; } ${STREETS} }`,
    'a/house.ashfox': `ashfox 1 structure house { import "std/structure/block/solids" as s; import "std/structure/block/shapes" as shapes; size = (7b,7b,7b); origin_y = -1b; palette { p = s.block_oak_planks; door = shapes.block_oak_door(facing = south, half = lower, hinge = left, open = false); } box { from = (0b,-1b,0b); to = (6b,-1b,6b); block = p; } floor ground { at = 0b; height = 5b; room hall { from = (0b,0b); size = (7b,7b); kind = hall; wall = p; floor = p; ceiling = p; interior { dna { arch = rustic; } } } facade hall.south { door { at = center; size = (1b,2b); block = door; hinge = left; } } } anchor gate : std.entry { at = (3b,1b,6b); normal = south; } }`,
  });
  const { files } = await worldGenerationFiles(slope, { jobs: 1 });
  const read = (name: string) => Buffer.from(files.find((f) => f.path.endsWith(name))!.bytes);
  const [live, reloaded] = [await openRegion(read, [0, -1]), await openRegion(read, [0, -1])];
  const stone = live.operations.blockId('terrain.AlpineRockSurface')!;
  const sand = live.operations.blockId('kit.gravel')!;
  const course = ({ operations }: typeof live) =>
    [7.75, 8.75, 9.25].map((y) => operations.pick([17.5, y, -7.5], [2, 0, 0])?.blockId);
  assert.deepEqual(course(live), [stone, sand, sand]);
  const beside = [18, 8, -7] as const;
  const edit = [{ cell: beside, blockId: stone, facing: 0, state: 0 }];
  assert.ok(!('failure' in live.operations.submit(live.spatial.revision, edit)));
  const saved = live.operations.save();
  assert.ok(!('failure' in reloaded.operations.submit(reloaded.spatial.revision, saved)));
  assert.deepEqual(reloaded.operations.pick([17.5, 8.75, -6.5], [2, 0, 0])?.cell, beside);
  assert.deepEqual(course(reloaded), [stone, sand, sand]);
  [live, reloaded].forEach((w) => w.dispose());
};

registerTest(withDelivery(run).then(checkCrowns).then(checkFilledCourse));
