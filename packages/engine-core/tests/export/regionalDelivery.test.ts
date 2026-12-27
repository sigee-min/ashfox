import { GameplayView } from '../../../library/sdk/three/examples/gameplay/view';
import { InputFocus } from '../../../library/sdk/three/examples/ux/focus';
import { type GridFrame } from '../../../library/sdk/three/examples/ux/grid';
import { PlayerInput } from '../../../library/sdk/three/examples/gameplay/view/input';
import { Feedback } from '../../../library/sdk/three/examples/ux/feedback';
import {
  ContainerPair,
  CraftQueue,
  HoldSelector,
} from '../../../library/sdk/three/examples/ux/workflows';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { regionalModel } from '../../../asset-build/src/node/regionalArchetype';
import { regionalCache } from '../../../asset-build/src/node/regionalCache';
import { createDiskCache } from '../../../asset-build/src/node/diskCache';
import * as compiler from '../../src/exports/regional';
import { openWorkspace } from '../../src/compiler/directory/packWorkspace';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { regionalSource } from '../support/regionalworld';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import {
  decodeVoxelRayPayload,
  traceVoxelDdaCpu,
  VOXEL_RAY_TIERS,
} from '../../../library/sdk/spec/voxelGi';
import { answerRegionalCase } from '../../../library/sdk/spec/regionalMovement';
import { querySpatial, readSpatial, type SpatialInstance } from '../../../library/sdk/spec/spatial';
import { measureAcousticRoom, roomObstruction } from '../../../library/sdk/spec/acoustics';
import vectors from '../../../library/sdk/spec/regionalVectors.json';
import { createRegionalBricks } from '../../../library/sdk/three/core/regionalBricks';
import { createRegionalInteriors } from '../../../library/sdk/three/core/regionalInteriors';
import { createRegionalDraw } from '../../../library/sdk/three/core/regionalDraw';
import { createRegionalShore } from '../../../library/sdk/three/core/regionalShore';
import { EntitySimulation } from '../../../library/sdk/three/adapters/v185';
import { CapsuleMotor, CapsuleMotion } from '../../../library/sdk/three/examples/gameplay/control';
import { Combat } from '../../../library/sdk/three/examples/gameplay/combat';
import {
  Navigation,
  NavigationCrowd,
} from '../../../library/sdk/three/examples/gameplay/navigation';
import { Mounts } from '../../../library/sdk/three/examples/gameplay/mount';
import type { MountBody, MountPort } from '../../../library/sdk/three/examples/spec/gameplay/mount';
import { Interactions } from '../../../library/sdk/three/examples/gameplay/interact';
import { SpatialWorld } from '../../../library/sdk/three/core/spatial/world';
import { RegionalSpatial } from '../../../library/sdk/three/core/spatial/regional';
import {
  openRegionalSource,
  type RegionalSource,
  regionalPlacements,
} from '../../../library/sdk/three/core/regionalSource';
import { createRegionalTileReader } from '../../../library/sdk/three/core/regionalTile';
import { createRegionalStream } from '../../../library/sdk/three/core/regionalStream';
import { VoxelRayGridResidency } from '../../../library/sdk/three/core/voxelGi/rayGrid';
import { regionalFacts } from '../../src/export/regionalFacts';
import { exteriorSampler, normalizeTerrain } from '../../src/compiler/world/regions';
import { sampleBaseTicks } from '../../src/compiler/world/regions/catchment';
import { propagateBlockLight } from '../../src/lighting/voxelLight';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { buildRayPayload } from '../../src/export/targets/gltf/world/regional/bricks';
import { captureQuads, liveQuads } from '../../src/export/targets/gltf/world/regional/quads';
import { turned } from '../../src/export/targets/gltf/world/regional/columns';
import { CELL_FLAG } from '../../src/export/targets/gltf/world/regional/types';
import { createRecordScope } from '../../src/project/stdlib/records';
import { checkDelivery, insides, withDelivery } from '../support/regionalfaces';
import { registerTest } from '../support/pending';
import {
  initialLights,
  kilnStructure,
  KIT,
  WORLD,
  post,
  structureOf,
  access,
  gridOf,
  scope,
  hosted,
  deliveryWorld,
  MAST_LAMPS,
} from '../support/regionaldelivery';

/** What a regional world delivers, and how the runtime reads and streams it (#3720). */
// Every block is drawn, also one tagged for interiors such as the lantern on this post.
const { bounds: lit, interior: outdoors } = structureOf('a/beacon.ashfox');
assert.equal(lit.max[1] - lit.min[1], 2);
assert.ok(!outdoors, 'a lamp out of doors loads as an inside');
const checkLid = async (
  source: RegionalSource,
  tile: spec.RegionalTileRecord,
  placed: spec.RegionalPlacement,
) => {
  const spatial = new RegionalSpatial(source, 'w');
  await spatial.load(tile.x, tile.z);
  const design = source.index.header.archetypes[placed.archetype]!;
  assert.equal(design.leaves?.[0]?.id, 'lid');
  const pose = {
    placement: placed.id,
    generation: spatial.revision.generation,
    leaf: 'lid',
    value: 86,
    expectedRevision: 0,
  };
  const [dx, dz] = turned(...design.pivot, placed.turn);
  const sight = {
    origin: [placed.x - dx, placed.y / 2 + 1.5, placed.z - dz],
    probe: { kind: 'point' },
    path: { kind: 'cast', direction: [0, -1, 0], travel: 1.25 },
    layers: ['model'],
    limit: 1,
  } as const;
  assert.equal(spatial.query(sight).hits[0]?.frame, 'lid');
  assert.equal(spatial.poseLeaf(pose), 1);
  assert.equal(spatial.query(sight).status, 'miss');
  spatial.evict(tile.x, tile.z);
  assert.equal(spatial.poseLeaf({ ...pose, expectedRevision: 1 }), undefined);
  await spatial.load(tile.x, tile.z);
  assert.equal(spatial.query(sight).status, 'miss');
  assert.equal(spatial.poseLeaf({ ...pose, expectedRevision: 1 }), undefined);
  spatial.dispose();
};

const readBack = async (root: string): Promise<void> => {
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
    const spatial = new RegionalSpatial(source, 'w');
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
    assert.equal(spatial.query(ground).status, 'hit');
    const homes = [];
    let chests = 0;
    for (const tile of source.index.tiles.values()) {
      if (tile.level || !tile.placements) continue;
      const rows = await regionalPlacements(source, tile, new AbortController().signal);
      for (const row of rows) {
        const { id } = source.index.header.archetypes[row.archetype]!;
        if (id === 'kit.hall') homes.push(row);
        if (id === 'kit.chest') {
          chests++;
          if (ranges) await checkLid(source, tile, row);
        }
      }
    }
    assert.equal(chests, 1);
    const [home, peer] = homes;
    const placement = home!.id,
      generation = spatial.revision.generation;
    const leaf = source.index.header.archetypes[home!.archetype]!.leaves![0]!.id;
    const pose = { placement, generation, leaf, value: 45, expectedRevision: 0 };
    assert.equal(spatial.poseLeaf({ ...pose, generation: generation + 1 }), undefined);
    assert.equal(spatial.poseLeaf(pose), 1);
    assert.equal(spatial.poseLeaf(pose), undefined);
    assert.equal(spatial.leafRevision(peer!.id), 0);
    const actor = { id: 'viewer', generation },
      target = { id: 'token', generation };
    const use = new Interactions(),
      world = {
        spatial,
        leafRevision: spatial.leafRevision.bind(spatial),
        poseLeaf: spatial.poseLeaf.bind(spatial),
      };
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
      bodies: [],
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
    assert.equal(spatial.poseLeaf({ ...pose, expectedRevision: 1 }), undefined);
    assert.throws(() => spatial.batch(() => spatial.evict(-1, -1)));
    assert.equal(spatial.query(ground).status, 'hit');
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
    const hall = source.index.header.archetypes.find((a) => a.id === 'kit.hall')!;
    const shell = hall.files.find((f) => f.role === 'interior.glb')!;
    const inside = new Set([source.index.header.archetypes.indexOf(hall)]);
    const room = await reader.ring([0, 0, 0], { inside });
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
      const single = createRegionalStream(
        source.index,
        { ...host, load },
        { ...bounds, requests: 1 },
      );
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
        const { loading, requestBytes } = single.stats();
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
    assert.deepEqual(hall.interior!.rooms, gridOf('a/kiln.ashfox').roomRecords);
    assert.ok(
      hall.lights!.some((l) => l.room && hall.interior!.rooms.some((r) => r.id === l.room)),
    );
    const cancel = new AbortController();
    cancel.abort();
    await assert.rejects(source.file(shell, cancel.signal), { name: 'AbortError' });
    assert.equal((await source.file(shell)).length, shell.bytes);
    for (const tile of source.index.tiles.values()) {
      await source.sections(tile, Object.keys(tile.sections));
    }
    // Water that names a body the scene does not have is refused by name.
    await assert.rejects(async () => {
      const { read } = createRegionalTileReader(source, 0);
      for (const tile of source.index.tiles.values())
        await read(tile, new AbortController().signal);
    }, /Regional tile_[0-9_-]+: water body 0, the scene has 0/);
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
  assert.ok(asked.indexOf('bricks') >= index.header.roots.length, 'bricks went before tiles');
  return { host: { ...host, behind: undefined, show: () => {}, release: () => {} }, bounds };
};
/** A visitor starts at an authored view, else on a street into the first plaza, else nowhere. */
const startViews = (authored: spec.RegionalScene['start']) => {
  assert.deepEqual(authored.position, [48, 30, 60]);
  assert.deepEqual(authored.target, [0, 10, 0]);
  const bare = WORLD.replace(/  preview gate[^}]*}/g, '');
  assert.throws(() => deliveryWorld(bare), /No start view/);
  const square = bare
    .replace('loops = 0;', 'loops = 0; civic = square;')
    .replace(
      '  path main',
      '  plaza square { in = core; size = (12b, 12b); style = k.yard; }\n  path main',
    );
  const { scene, plan } = deliveryWorld(square);
  const { start } = scene.file;
  const cellAt = ([x, , z]: readonly number[]) =>
    plan.zones[0]!.ground.find((cell) => cell.x === x! - 0.5 && cell.z === z! - 0.5)!;
  const [eye, middle] = [cellAt(start.position), cellAt(start.target)];
  assert.deepEqual([eye.surface, middle.surface], ['street', 'plaza']);
  assert.equal(start.position[1], eye.y / 2 + 1.6);
};
/** A lower rank `z` is nearer, and the budget holds one child set. */
const residency = async (
  { header, tiles, tileBytes, ...given }: typeof vectors.residency,
  lost?: string,
) => {
  const keyed = new Map(tiles.map((tile) => [tile.key, tile]));
  const index = { header, tiles: keyed } as unknown as spec.RegionalIndex;
  const uploads: string[] = [];
  const gone: string[] = [];
  const host = {
    requestBytes: () => tileBytes,
    load: async (tile: spec.RegionalTileRecord) => {
      // The farther group finishes first. It must not mount just to be evicted.
      if (!tile.level && tile.x < 2) await new Promise((done) => setImmediate(done));
      assert.notEqual(spec.regionalTileKey(tile.level, tile.x, tile.z), lost, 'lost tile');
      return tile;
    },
    residentBytes: () => tileBytes,
    mount: ({ level, x, z }: spec.RegionalTileRecord) =>
      uploads.push(spec.regionalTileKey(level, x, z)),
    show: () => undefined,
    release: (at: number) => void gone.push(uploads[at - 1]!),
  };
  const stream = createRegionalStream(index, host, given.budget);
  stream.retarget([given.eye[0]!, given.eye[1]!], given.reach);
  await stream.settle((tile) => tile.z);
  if (!lost) {
    // From afar the finest tiles are hidden: they give way to what is held, the farthest first.
    stream.retarget([5000, 0], given.reach);
    stream.step((tile) => tile.z);
    assert.ok(stream.hold(2 * tileBytes), 'hidden tiles keep room from what is held');
    assert.ok(!stream.hold(3 * tileBytes), 'shown tiles gave way');
    assert.deepEqual(gone, ['0/0/1', '0/1/1']);
  }
  stream.dispose();
  assert.equal(gone.length, uploads.length, 'dispose releases every tile it mounted');
  const late = createRegionalStream(index, host, given.budget);
  late.retarget([given.eye[0]!, given.eye[1]!], given.reach);
  late.step((tile) => tile.z);
  late.dispose();
  await new Promise((done) => setImmediate(done));
  assert.equal(uploads.length, gone.length, 'a load that ends after dispose is mounted');
  if (!lost) {
    assert.deepEqual(uploads, given.uploads, 'tiles take memory in another order');
    const near = createRegionalStream(index, host, given.budget);
    await near.settle(() => 0);
    near.retarget([given.eye[0]!, given.eye[1]!], given.reach);
    near.step(() => 1);
    await new Promise((done) => setImmediate(done));
    near.step(() => 1);
    const room = given.budget.residentBytes * 0.75 - header.roots.length * tileBytes;
    assert.equal(near.hold(room), true, 'a pending refinement must yield to the room');
    await near.settle(() => 0);
    assert.equal(near.stats().residentBytes, room + header.roots.length * tileBytes);
    assert.equal(near.shown().length, header.roots.length);
    near.free(room);
    await near.settle(() => 0);
    for (const side of [1, 0]) {
      await near.settle((tile) => Math.abs(Math.floor(tile.x / 2) - side));
      const fine = near.shown().filter((tile) => tile.level === 0);
      assert.equal(fine.length, 4);
      assert.ok(
        fine.every((tile) => Math.floor(tile.x / 2) === side),
        'far ground kept the slot',
      );
    }
    // No hidden tiles remain. A covering swap must make progress even at equal rank.
    assert.equal(near.hold(room), 'pending');
    let swaps = 0;
    await near.settle(
      () => 0,
      () => {
        assert.equal(++swaps, 1);
        const shown = near.shown().map((t) => spec.regionalTileKey(t.level, t.x, t.z));
        assert.deepEqual(shown.sort(), given.uploads.slice(0, header.roots.length));
        assert.equal(near.hold(room), true);
      },
    );
    assert.equal(swaps, 1);
    assert.equal(near.stats().residentBytes, room + header.roots.length * tileBytes);
    const count = uploads.length;
    await near.settle(() => 0);
    assert.equal(uploads.length, count);
    near.free(room);
    await near.settle(() => 0);
    assert.equal(near.shown().filter((t) => !t.level).length, 4);
    near.dispose();

    const left = tiles[0]!;
    keyed.set(left.key, { ...left, wayEdgeErrorBlocks: 1 });
    const zoom = createRegionalStream(index, host, given.budget);
    for (const scale of [2, 0.5, 2]) {
      zoom.retarget([5000, 0], given.reach, () => scale);
      if (zoom.shown().length === 2) {
        assert.equal(zoom.stats().wayErrorPixels, 2);
        assert.equal(zoom.stats().wayTilesOverLimit, 1);
        assert.equal(zoom.stats().readyForView, false);
      }
      await zoom.settle(() => 0);
      assert.ok(zoom.stats().readyForView);
      assert.equal(zoom.shown().length, scale === 0.5 ? 2 : 5);
    }
    zoom.prepare(() => 0.5);
    await zoom.settle(() => 0);
    assert.ok(zoom.stats().prepared && zoom.shown().length === 5);
    zoom.retarget([5000, 0], given.reach, () => 0.5, true);
    assert.ok(!zoom.stats().prepared && zoom.shown().length === 2);
    zoom.dispose();
    keyed.set(left.key, left);

    // The grandchildren rank nearer than their own cover, but only the cover fits.
    const root = { ...tiles[0]!, key: '2/0/0', level: 2, children: 3 };
    keyed.set(root.key, root);
    let reads = 0;
    const nested = createRegionalStream(
      { ...index, header: { ...index.header, rootLevel: root.level, roots: [[0, 0]] } },
      { ...host, load: (tile) => (++reads, host.load(tile)) },
      given.budget,
    );
    const held = room - tileBytes;
    assert.equal(nested.hold(held), true);
    nested.retarget([given.eye[0]!, given.eye[1]!], given.reach);
    const rank = (tile: spec.RegionalTileRecord) => tile.level;
    await nested.settle(rank, () => assert.ok(reads <= keyed.size, 'cover requested again'));
    assert.deepEqual(nested.shown().map(rank), [1, 1]);
    assert.equal(nested.stats().loading, 0);
    assert.equal(nested.stats().requestBytes, 0);
    assert.equal(nested.stats().residentBytes, held + (header.roots.length + 1) * tileBytes);
    const settled = reads;
    await nested.settle(rank);
    assert.equal(reads, settled);
    nested.retarget([5000, 0], given.reach);
    await nested.settle(rank);
    assert.deepEqual(nested.shown().map(rank), [root.level]);
    nested.free(held);
    nested.dispose();
  } else {
    // The other set of children gets the room that the set of the lost tile cannot use.
    const others = ['0/2/0', '0/3/0', '0/2/1', '0/3/1'].filter((key) => !uploads.includes(key));
    assert.deepEqual(others, [], `a lost tile keeps room from the others: ${uploads}`);
  }
};
/** The loaded tile keeps enclosed solids, including the biased origin of a ray. */
const buried = (): void => {
  const [pad, height] = [1, 48];
  const size = 8 + 2 * pad;
  // Matter up to the seventeenth block of three bricks of eight.
  const codes = new Uint16Array(size * size * height).map((_, at) => Number(at % height < 34));
  const volume = { size, pad, y0: 0, height, codes } as Parameters<typeof buildRayPayload>[0];
  const cells = {
    flags: Uint8Array.of(0, CELL_FLAG.opaque),
    albedo: new Float32Array(3),
    emissive: new Float32Array(6),
    extent: new Float32Array(2),
  };
  const bytes = buildRayPayload(
    volume,
    { tx: 0, tz: 0, columns: { side: 8 } } as Parameters<typeof buildRayPayload>[1],
    { blockMeters: 1, cells } as unknown as Parameters<typeof buildRayPayload>[2],
  );
  assert.deepEqual([...bytes], vectors.ray);
  const { bricks } = decodeVoxelRayPayload(bytes);
  const map = {
    getBrick: (_x: number, y: number) => bricks.find((b) => b.by === y) ?? ('empty' as const),
  };
  const status = (y: number) => traceVoxelDdaCpu(map, [3.5, y, 3.5], [1, 0, 0], 1, 8).status;
  assert.deepEqual([status(3.5), status(18.5)], [2, 1]);
  assert.throws(() => decodeVoxelRayPayload(bytes.subarray(0, -1)));
  for (const [at, value] of vectors.badRay) {
    const broken = bytes.slice();
    broken[at!] = value!;
    assert.throws(() => decodeVoxelRayPayload(broken));
  }
};

/** Only a finest tile has banks: the water of a coarse one does not grow the damp ground. */
const banked = (): void => {
  const waterMeshes = new Set<THREE.Mesh>();
  const deps = { waterMeshes, adoptWaterConfig: () => undefined } as object;
  const header = {} as spec.RegionalHeader;
  const draw = createRegionalDraw(
    deps as Parameters<typeof createRegionalDraw>[0],
    header,
    new Map(),
  );
  for (const level of [0, 3]) {
    const water = new THREE.PlaneGeometry(16, 16).rotateX(-Math.PI / 2).translate(level * 64, 0, 0);
    const mesh = new THREE.Mesh(water);
    mesh.userData.ashfoxRole = 'water';
    const tile = { root: new THREE.Group().add(mesh), meshes: [mesh], tile: { level } };
    const data = { ...tile, placements: [], plants: [] } as object;
    draw.show(data as Parameters<typeof draw.show>[0], true);
  }
  const shore = createRegionalShore(1, [0, 1]);
  shore.sync(draw.banks);
  assert.deepEqual([waterMeshes.size, 1 / shore.map.bounds.z], [2, 32], 'coarse water is banked');
};
/**
 * Light bricks: only those inside the window at the eye take a place, the nearest first,
 * whatever order their tiles arrive in.
 */
const bricksInWindow = (): void => {
  const cfg = {
    ...VOXEL_RAY_TIERS.balanced,
    indirectionBricks: [4, 2, 4] as const,
    poolBricks: [2, 2, 1] as const,
    maxBricks: 4,
    dirtyBricksPerFrame: 2,
  };
  // Three tiles of 16 m in a row; each brick is filled with its own number.
  const tiles = [
    [1, 2],
    [3, 4],
    [5, 6, 7],
  ].map((ids, cx) => ({
    owner: `${cx}`,
    originX: cx * 16,
    payload: {
      cx,
      cz: 0,
      minBy: 0,
      maxBy: 0,
      bricks: ids.map((id) => ({
        bx: id === 7 ? 5 : id - 1,
        by: 0,
        bz: id === 7 ? 1 : 0,
        flags: 0,
        albedoOcc: new Uint8Array(2048).fill(id),
        emissiveRad: new Uint8Array(2048),
      })),
    },
  }));
  /** The number each brick cell of the window shows; 0 is missing, -1 is empty. */
  const shown = (grid: VoxelRayGridResidency) =>
    Array.from({ length: 32 }, (_, cell) => {
      const [low, high, , state] = grid.indirectionData.subarray(cell * 4, cell * 4 + 4);
      const slot = low! + high! * 256;
      const at = (Math.floor(slot / 2) % 2) * 8 * 16 + (slot % 2) * 8;
      return state === 255 ? grid.geomData[at * 4]! : state === 128 ? -1 : 0;
    });
  const after = (order: readonly number[], eye: number) => {
    const grid = new VoxelRayGridResidency('balanced', cfg);
    for (const i of order) {
      // A negative entry takes the tile away again.
      const { owner, payload, originX } = tiles[Math.abs(i) - 1]!;
      if (i < 0) grid.unloadChunk(owner);
      else grid.commitChunk(owner, payload, 16, originX, 0);
      grid.flush({ x: eye, y: 4, z: 4 });
    }
    while (grid.flush({ x: eye, y: 4, z: 4 }) > 0);
    return { grid, cells: shown(grid) };
  };
  const numbers = (cells: number[]) => cells.filter((id) => id > 0).sort();
  const first = after([1, 2, 3], 44);
  assert.deepEqual(numbers(first.cells), [4, 5, 6, 7], 'the nearest four inside the window');
  const { outsideBricks, unplacedBricks } = first.grid.getDiagnostics();
  assert.deepEqual([outsideBricks, unplacedBricks], [2, 1]);
  assert.deepEqual(after([3, 2, -3, 1, 3], 44).cells, first.cells, 'another order of arrival');
  // The eye walks to the other end: the window follows, and all inside it have a place.
  while (first.grid.flush({ x: 4, y: 4, z: 4 }) > 0);
  assert.deepEqual(numbers(shown(first.grid)), [1, 2, 3, 4]);
  assert.deepEqual(shown(first.grid), after([2, 3, 1], 4).cells, 'the path of the eye');
};
/** A hall with one chair in it, held against the budget of a real stream of the vector tiles. */
const furnishing = async ({ header, tiles, budget }: typeof vectors.residency) => {
  const file = (role: string, bytes: number) => ({ role, path: role, bytes, sha256: '' });
  const bounds = { min: [-1, 0, -1], max: [1, 2, 1] };
  const room = budget.residentBytes * 0.75;
  const chair = { archetype: 1, position: [1, 1, 0], rotation: 90 };
  const chairFile = file('exterior.glb', 5);
  const house = {
    id: 'hall',
    pivot: [2, 0],
    bounds,
    files: [file('interior.glb', room - chairFile.bytes)],
    interior: { shell: true, rooms: [], origin: [0, 0, 0], props: [chair] },
  };
  const bare = { ...house.interior, shell: false, props: [] };
  const world = {
    blockMeters: 1,
    archetypes: [
      house,
      { id: 'chair', pivot: [1, 0], bounds, files: [chairFile] },
      { ...house, id: 'other' },
      { ...house, files: [], interior: { ...bare, rooms: gridOf('a/kiln.ashfox').roomRecords } },
      { ...house, files: [], interior: bare },
    ],
  } as unknown as spec.RegionalHeader;
  const index = { header, tiles: new Map(tiles.map((tile) => [tile.key, tile])) };
  const host = {
    requestBytes: () => 1,
    load: async (tile: spec.RegionalTileRecord) => tile,
    residentBytes: () => 10,
    mount: (tile: spec.RegionalTileRecord) => tile,
    show: () => undefined,
    release: () => undefined,
  };
  let opacity: ReadonlyMap<string, number> = new Map();
  const run = async (lost?: number, pair?: 'shared' | 'swap' | 'empty' | 'neighbours') => {
    const swap = pair === 'swap';
    const drops: number[] = [];
    const stream = createRegionalStream(
      index as unknown as spec.RegionalIndex,
      host,
      swap || pair === 'neighbours'
        ? { ...budget, residentBytes: budget.residentBytes * 2 }
        : budget,
    );
    const present = new Map([0, 2, 3, 4].map((key) => [key, null as never] as const));
    const requests: number[] = [];
    const errors = new Map<number, string>();
    let spots: ReadonlyMap<number, readonly { elements: number[] }[]> = new Map();
    let standing: readonly string[] = [];
    let lit: string[] = [];
    const interiors = createRegionalInteriors(world, {
      stream,
      draw: {
        cover: (next) => (opacity = next),
        furnish: (next, rooms) => ((spots = next), (standing = [...rooms])),
        forget: (key) => {
          assert.ok(!spots.has(key), 'backing before release');
        },
      },
      models: {
        models: present,
        errors,
        loadInside: async (key) => {
          requests.push(key);
          await Promise.resolve();
          if (key === lost) errors.set(key, 'lost');
          else present.set(key, null as never);
        },
        drop: (key) => {
          drops.push(key);
          if (errors.delete(key)) lost = undefined;
          return present.delete(key);
        },
      },
    });
    const events: Parameters<typeof interiors.update>[2] = [];
    const placements: spec.RegionalPlacement[] = [
      { id: 'h', archetype: pair === 'empty' ? 3 : 0, ...ANCHOR },
    ];
    if (pair === 'empty') {
      placements.push(
        { ...placements[0]!, id: 'second', turn: 1, x: 8 },
        { ...placements[0]!, id: 'outdoors', archetype: 4 },
      );
    } else if (pair)
      placements.push({
        ...placements[0]!,
        id: 'second',
        ...(swap && { x: 150, archetype: 2 }),
        ...(pair === 'neighbours' && { archetype: 2 }),
      });
    const ground = [{ tile: tiles[0] as unknown as spec.RegionalTileRecord, placements }];
    const eye = (x: number) => ({ x, y: 0, z: 0 }) as Parameters<typeof interiors.update>[1];
    const see = async (x: number, accept = true) => {
      interiors.update(ground, eye(x), events, (next) => {
        if (accept) lit = next.map(({ id }) => id);
        return accept;
      });
      assert.deepEqual([...standing, ...opacity.keys()].sort(), [...lit].sort());
      await interiors.loading();
      return [...spots.keys()].sort();
    };
    const standingNow = () => standing;
    return {
      requests,
      present,
      errors,
      drops,
      stream,
      see,
      events,
      standingNow,
      spot: () => spots.get(1)![0]!.elements,
    };
  };

  const outside = await run(undefined, 'neighbours');
  outside.present.delete(0);
  outside.errors.set(0, 'unavailable');
  for (const x of [0, 0, 0, 100, 0, 0]) {
    const spots = await outside.see(x);
    assert.ok(!spots.includes(-1));
    assert.equal(outside.stream.stats().residentBytes, x ? 0 : room);
  }
  assert.deepEqual(outside.requests, [-3, 1, -3, 1]);
  assert.deepEqual(outside.standingNow(), ['second']);
  assert.deepEqual(
    outside.events.map((e) => e.type === 'failed' && e.reason),
    ['exterior of h: unavailable'],
  );
  outside.errors.clear();
  await outside.see(0);
  assert.deepEqual(outside.standingNow(), ['second'], 'still loading');
  outside.present.set(0, null as never);
  await outside.see(0);
  assert.deepEqual(await outside.see(0), [-1, -3, 1]);
  assert.equal(outside.stream.stats().residentBytes, room * 2 - chairFile.bytes);
  outside.present.delete(0);
  outside.errors.set(0, 'unavailable');
  assert.deepEqual(await outside.see(0), [-3, 1]);
  assert.equal(outside.events.length, 2);
  assert.deepEqual(outside.drops.slice(-1), [-1]);
  assert.equal(outside.stream.stats().residentBytes, room);
  await outside.see(100);
  assert.equal(outside.stream.stats().residentBytes, 0);
  const missing = await run(undefined, 'shared');
  missing.present.delete(0);
  missing.errors.set(0, 'lost');
  for (const x of [0, 100, 0]) assert.deepEqual(await missing.see(x), []);
  assert.deepEqual(missing.requests, []);
  assert.deepEqual(
    missing.events.map((e) => e.type === 'failed' && e.reason),
    ['exterior of h: lost', 'exterior of second: lost'],
  );
  const empty = await run(undefined, 'empty');
  for (const x of [0, 150, 0]) {
    assert.deepEqual(await empty.see(x), []);
    assert.deepEqual(empty.standingNow(), x ? [] : ['h', 'second']);
    assert.equal(empty.stream.stats().residentBytes, 0);
  }
  assert.deepEqual(empty.drops, []);
  for (const x of [62, 65, 68, 65, 65, 62]) {
    await empty.see(x);
    const fade = opacity;
    assert.ok(fade.get('h')! > 0 && fade.get('h')! < 1);
    assert.ok((fade.get('second') ?? 0) < fade.get('h')!);
    assert.equal(empty.stream.stats().residentBytes, 0);
  }
  const swap = await run(undefined, 'swap');
  const both = room * 2 - chairFile.bytes;
  for (const [x, accept, shell, bytes] of [
    [0, true, 0, room],
    [0, true, -1, room],
    [88, true, -1, both],
    [90, false, -1, both],
    [90, false, -1, both],
    [0, true, -1, room],
    [88, true, -1, both],
    [90, false, -1, both],
    [90, true, -3, room],
    [250, true, 0, 0],
  ] as const) {
    assert.deepEqual(await swap.see(x, accept), shell ? [shell, 1] : []);
    assert.deepEqual(swap.standingNow(), shell ? [shell === -1 ? 'h' : 'second'] : []);
    assert.equal(swap.stream.stats().residentBytes, bytes);
  }
  assert.deepEqual(swap.events, []);
  assert.deepEqual(swap.drops.sort(), [-1, -3, -3, 1]);
  const pair = await run(undefined, 'shared');
  await Promise.all([pair.see(10), pair.see(100)]);
  assert.equal(pair.stream.stats().residentBytes, 0);
  await pair.see(10);
  assert.deepEqual(await pair.see(10), [-1, 1]);
  assert.deepEqual(pair.standingNow(), ['h', 'second']);
  assert.equal(pair.stream.stats().residentBytes, room);
  await pair.see(100);
  assert.equal(pair.stream.stats().residentBytes, 0);
  const { stream, see, events, standingNow, spot } = await run();
  assert.deepEqual(await see(73.5), [], 'loads past 72 m');
  assert.deepEqual(await see(73), []);
  assert.deepEqual(await see(73), [-1, 1]);
  assert.deepEqual(standingNow(), ['h'], 'its windows lose their backing');
  // Turned a quarter, a point a block toward +Z from the pivot of the chair stands toward +X.
  const [m0, m1, m2, , , , , , m8, m9, m10, , m12, m13, m14] = spot();
  const at = [m0! + m8! + m12!, m1! + m9! + m13!, m2! + m10! + m14!].map(Math.round);
  assert.deepEqual(at, [2, 1, 0]);
  assert.deepEqual(await see(89), [-1, 1], 'kept for 16 m more');
  assert.deepEqual(await see(90), []);
  assert.deepEqual(standingNow(), [], 'and have it again');
  await see(10);
  for (let frame = 0; frame < 20; frame += 1) {
    stream.step((tile) => tile.z);
    await new Promise((done) => setImmediate(done));
  }
  assert.ok(stream.stats().ready > 0, 'a tile waits for an interior');
  assert.deepEqual([await see(10), await see(10)], [[], []], 'tiles come first');
  assert.deepEqual(
    events.map((event) => event.type === 'failed' && event.reason),
    ['interior of h: the memory budget has no room for it'],
  );
  for (const lost of [1, -1]) {
    const broken = await run(lost);
    assert.deepEqual([await broken.see(10), await broken.see(10)], [[], []]);
    assert.deepEqual(broken.standingNow(), [], 'an incomplete room keeps its backing');
    assert.equal(broken.stream.stats().residentBytes, 0);
    assert.deepEqual(
      broken.events.map((e) => e.type === 'failed' && e.reason),
      ['interior of h: lost'],
    );
    await broken.see(100);
    assert.deepEqual(await broken.see(10), []);
    assert.deepEqual(await broken.see(10), [-1, 1]);
  }
};
const ANCHOR = { x: 0, y: 0, z: 0, turn: 0 } as const;

const run = async (root: string): Promise<void> => {
  const { selection, movement } = vectors;
  const tiles = new Map(selection.tiles.map((tile) => [tile.key, tile]));
  const index = {
    header: selection.header as unknown as spec.RegionalHeader,
    tiles,
  };
  for (const { eye, reach, shown, name, pixels } of selection.cases) {
    assert.deepEqual(
      spec.selectRegionalTiles(index, [eye[0]!, eye[1]!], reach, () => pixels ?? 1),
      shown,
      name,
    );
  }
  // One opaque texel in two quads of a cut-out: a plain average would cut both away.
  const leaf = new Uint8Array(64);
  [leaf[3], leaf[11]] = [255, 200];
  const image = { slot: 'base' as const, width: 4, height: 4, layers: [leaf], cutoffs: [0.5] };
  const passing = delivery
    .layerMips(image, 0)
    .map(({ data }) => data.filter((alpha, i) => i % 4 === 3 && alpha >= 128).length);
  assert.deepEqual(passing, [2, 1, 0], 'cut-out coverage');
  // A block of light reaches as far in half block rows as in whole blocks.
  const flood = (rows: number) => {
    const source = Array.from({ length: rows }, (_, row) => 84 * rows + row);
    return [...propagateBlockLight([9, 20 * rows, 1], new Uint8Array(180 * rows), source, 1, rows)];
  };
  assert.deepEqual(
    flood(2),
    flood(1).flatMap((level) => [level, level]),
    'reach in half rows',
  );
  for (const step of [...movement.ways, ...movement.poses]) {
    assert.deepEqual(answerRegionalCase(movement.actor, step), step.expect, step.name);
  }
  const { revision, root: frame, body, cases: queries } = vectors.spatial;
  const decoded = readSpatial(Buffer.from(JSON.stringify(body)));
  const entity: SpatialInstance = {
    id: 'e',
    root: JSON.parse(JSON.stringify(frame)),
    body: decoded,
  };
  for (const row of queries) {
    const chunk = (key: string) => ('missing' in row && key === row.missing ? undefined : [entity]);
    const snapshot = { revision, blockMeters: 1, tileBlocks: 64, chunk };
    const query = JSON.parse(JSON.stringify(row.query));
    const result = querySpatial(snapshot, query);
    const native = new SpatialWorld(revision, 1, 64);
    for (const x of [-1, 0])
      for (const z of [-1, 0]) {
        const data = chunk(spec.regionalChunkKey(revision.world, { level: 0, x, z }));
        if (data) native.publish(x, z, data);
      }
    if (row.name === 'ray' || row.name === 'seam') {
      const room = measureAcousticRoom(
        native,
        { profiles: {}, surfaces: {}, zones: [], impulses: {} },
        query.origin,
      );
      assert.equal(room.confidence, row.name === 'ray' ? 1 : 0);
      if (room.confidence) assert.equal(room.reflections[0], 2 / 343);
      assert.equal(
        roomObstruction(native, query.origin, [1.5, 0.5, 0.5]),
        room.confidence ? 1 : undefined,
      );
    }
    const got = native.query(query);
    assert.equal(result.status, row.status, row.name);
    assert.equal(got.status, result.status, row.name);
    assert.equal(got.hits.length, result.hits.length, row.name);
    for (const [i, hit] of got.hits.entries()) {
      assert.equal(hit.id, result.hits[i]!.id, row.name);
      assert.ok(Math.abs(hit.distance - result.hits[i]!.distance) < 1e-10, row.name);
    }
    if ('distance' in row)
      assert.ok(Math.abs(result.hits[0]!.distance - row.distance!) < 1e-10, row.name);
  }
  const lane = new SpatialWorld(revision, 1, 64);
  const { boxes, trace } = vectors.control;
  const course = readSpatial(Buffer.from(JSON.stringify({ ...body, boxes })));
  lane.publish(0, 0, [{ ...entity, body: course }]);
  const sim = new EntitySimulation(1, lane);
  const instance = sim.spawn('scout');
  const combat = new Combat();
  const cue = {
    instance,
    generation: 1,
    cycle: 0,
    eventId: 'cut',
    startSeconds: 0,
    endSeconds: 1,
    semantic: 'hit_window',
  } as const;
  const posedAt = (x: number): SpatialInstance['root'] => ({ ...entity.root, pos: [x, 1, 0.5] });
  const blade = {
    previous: posedAt(0),
    current: posedAt(4),
    offset: [0, 0, 0],
    radius: 0.01,
  } as const;
  const zone = {
    ...blade,
    region: 'arm',
    surface: 'wood',
    previous: posedAt(3),
    current: posedAt(1),
  };
  const grip = posedAt(1);
  const turn = {
    ...grip,
    basis: [
      [0, 0, 1],
      [0, 1, 0],
      [-1, 0, 0],
    ],
  } as const;
  const edge = { ...blade, previous: grip, current: turn, offset: [1, 0, 0] } as const;
  const diagonal = { ...grip, pos: [1 + Math.SQRT1_2, 1, 0.5 + Math.SQRT1_2] } as const;
  const bodies = [
    { instance, attacks: [blade, edge], hurt: [zone] },
    { instance: sim.spawn('dummy'), attacks: [], hurt: [zone, zone] },
    {
      instance: sim.spawn('thin'),
      attacks: [],
      hurt: [{ ...zone, previous: diagonal, current: diagonal }],
    },
  ];
  const hits: number[] = [];
  for (const [cycle, time] of [0.4, 0.6].entries()) {
    combat.cue({ ...cue, cycle, edge: 'open', time: 0.2 }, 0);
    combat.cue({ ...cue, cycle, edge: 'close', time }, 0);
  }
  for (let replay = 0; replay < 2; replay++)
    assert.ok(combat.step(0, 1, bodies, lane, (h) => hits.push(h.time) > 0));
  assert.equal(hits.length, 2);
  assert.ok(Math.abs(hits[0]! - (0.5 - (4 * Math.asin(0.01)) / Math.PI)) < 0.0002);
  assert.ok(Math.abs(hits[1]! - 2.98 / 6) < 1e-10);
  const profile = {
    height: 1.75,
    radius: 0.25,
    stepHeight: 0.5,
    minGroundY: 0.7,
    gravity: 10,
    jumpSpeed: 4,
    waterDrag: 2,
    buoyancy: 1.5,
  };
  const min = [0.5, 0, 0.5] as const,
    goal = [2.5, 0, 0.5] as const;
  const nav = new Navigation({ min, top: 4, width: 5, depth: 1, pitch: 1 }, profile);
  const field = nav.request(goal),
    single = nav.request(goal, min),
    beyond = nav.request([4.5, 0, 0.5], min);
  nav.advance(lane, 1);
  assert.equal(nav.route(single).status, 'pending');
  nav.advance(lane, 20);
  const route = nav.route(field, min);
  assert.equal(route.status, 'path');
  assert.deepEqual(route.points, [min, [1.5, 0.5, 0.5], goal]);
  assert.deepEqual(nav.route(single).points, route.points);
  assert.equal(nav.route(beyond).status, 'partial');
  const followers = new NavigationCrowd({ capacity: 1 }, profile);
  const moving = new CapsuleMotion([0.6, 0, 0.5]);
  followers.follow(0, route, 2);
  followers.sample(0, moving);
  followers.steer(0.02);
  assert.ok(followers.velocity(0)[0] > 0);
  lane.evict(0, 0);
  nav.advance(lane, 0);
  assert.equal(route.status, 'stale');
  followers.sample(0, moving);
  followers.steer(0.02);
  assert.equal(followers.velocity(0)[0], 0);
  lane.publish(0, 0, [{ ...entity, body: course }]);
  const motor = new CapsuleMotor(profile, instance);
  sim.ready(instance, { move: motor.move });
  sim.command({ kind: 'place', instance, frame: { ...entity.root, pos: [0.5, 0, 0.5] } });
  for (const [dx = 0, x = 0, y = 0, id] of trace) {
    motor.velocity = [dx, 0, 0];
    sim.advance(1);
    const actor = motor.motion!;
    assert.deepEqual(sim.state(instance)?.current.pos, actor.position);
    assert.ok(Math.hypot(actor.position[0] - x, actor.position[1] - y) < 1e-9);
    assert.equal(actor.groundId, JSON.stringify(['e', id]));
    assert.ok(Math.abs(actor.actual[0] + actor.rejected[0] - dx) < 1e-9);
    assert.equal(actor.status, dx === 100 ? 'unknown' : 'ok');
    if (!dx) assert.equal(lane.stats.calls, 0);
  }
  const carrier = sim.spawn('e');
  const size = [0.25, 0.25, 0.25] as const;
  const bone = { ...entity.root, pos: [0, 0, 0] as [number, number, number] };
  const port: MountPort = {
    carrier,
    bone,
    driver: true,
    space: {
      id: 'ride',
      bone: 'root',
      role: 'seat',
      origin: [1.5, 0.5, 0.5],
      rotation: [0, 0, 0],
      mirror: false,
      capacity: size,
      load: size,
      lift: 0,
      entry: [1, 0, 0],
      exit: [2, 0, 0],
      time: 0,
    },
  };
  const rider: MountBody = {
    instance,
    role: 'seat',
    size,
    offset: [0, 0, 0],
    capsule: { radius: 0.125, height: 0.25 },
    probes: [{ center: [0, 0.125, 0], radius: 0.125, axis: [0, 0, 0] }],
  };
  let resident = true;
  const changes: string[] = [];
  const mounts = new Mounts({
    active: (a) => a.id !== carrier.id || resident,
    port: () => port,
    authorize: () => true,
    control: (_, c) => changes.push(c?.id ?? 'free'),
    recover: () => changes.push('held'),
  });
  const claim = () => mounts.reserve(rider, carrier, 'ride')!;
  assert.ok(mounts.cancel(claim()));
  const token = claim();
  assert.equal(
    mounts.reserve({ ...rider, instance: sim.spawn('other') }, carrier, 'ride'),
    undefined,
  );
  lane.frame();
  assert.deepEqual(
    mounts.board(lane, token, { ...entity.root, pos: [2.5, 0.5, 0.5] }, 0, 1)?.pos,
    port.space.origin,
  );
  assert.equal(
    mounts.dismount(lane, instance, [{ above: [4, 1, 0.5], drop: 2, water: false }]),
    undefined,
  );
  assert.equal(mounts.query(carrier, 'ride')?.status, 'occupied');
  bone.pos[1] = 0.125;
  const release = lane.bind({ ...entity, root: bone, body: course });
  lane.frame();
  assert.deepEqual(mounts.follow(lane, instance, 2, 0.5)?.pos, [1.5, 0.625, 0.5]);
  assert.equal(
    mounts.drive(instance, { steering: 0, brake: 1, propulsion: 0 }, (c) => changes.push(c.id)),
    true,
  );
  release();
  resident = false;
  mounts.maintain();
  mounts.maintain();
  assert.deepEqual(changes, ['e', 'e', 'free', 'held']);
  const controls = new PlayerInput();
  controls.bind([{ control: 'KeyW', action: 'jump' }], [{ control: 'KeyW', action: 'run' }]);
  controls.sample('KeyW', 1);
  controls.sample('KeyW', 1);
  assert.deepEqual(controls.drain(), [{ action: 'jump', pressed: true }]);
  assert.deepEqual(controls.drain(), []);
  controls.clear();
  assert.equal(controls.axis('jump'), 0);
  controls.bind(['PadSouth', 'KeyE'].map((control) => ({ control, action: 'use' })));
  controls.sample('PadSouth', 1);
  assert.equal(controls.usingPad, true);
  controls.sample('KeyE', 1);
  controls.sample('PadSouth', 1);
  assert.equal(controls.usingPad, false);
  controls.clear();
  const focus = new InputFocus('back', 'aim', 'toggle');
  const tap = (action: string, edge: number) =>
    focus.route({ kind: 'action', action, edge, phase: 'activate', device: 'pad' });
  controls.inject('walk', 1);
  controls.inject('aim', 1);
  focus.drain(controls, 'pad', () => {});
  assert.equal(focus.aiming, true);
  focus.push({ kind: 'modal', control: 'bag' });
  focus.push({ kind: 'radial', control: 'wheel' });
  focus.push({ kind: 'text', control: 'name' });
  focus.push({ kind: 'pause', control: 'pause' });
  assert.equal(tap('back', 1), undefined);
  assert.equal(tap('back', 3)?.effect, 'pop');
  focus.capture('touch');
  focus.composing = true;
  for (const [i, effect] of ['composition', 'gesture', 'pop', 'pop', 'pop'].entries()) {
    assert.equal(tap('back', i + 4)?.effect, effect);
    assert.equal(tap('back', i + 4), undefined);
  }
  assert.equal(focus.aiming, false);
  assert.equal(focus.axis(controls, 'walk'), 0);
  controls.clear();
  controls.inject('walk', 1);
  controls.impulse('wheel', 1);
  focus.drain(controls, 'pad', () => assert.fail('held pad repeated after unlock'));
  assert.deepEqual(focus.finishFrame(controls, ['wheel']), [0]);
  controls.inject('walk', 0);
  controls.inject('walk', 1);
  const routed: string[] = [];
  focus.drain(controls, 'pad', (r) => routed.push(r.owner));
  assert.deepEqual(routed, ['gameplay']);
  focus.push({ kind: 'hud', control: 'map', actions: ['drag'] });
  assert.equal(tap('fire', 12)?.owner, 'gameplay');
  focus.capture('pad', 'drag');
  assert.equal(tap('fire', 13)?.owner, 'map');
  assert.equal(tap('back', 14)?.effect, 'gesture');
  assert.equal(tap('fire', 15)?.owner, 'gameplay');
  const wheel = new HoldSelector('tools', 5, 0.2, 0.1);
  const sectors = ['pick', 'axe', 'bow', 'rod'].map((action) => ({
    action,
    enabled: action !== 'bow',
  }));
  for (const [time, x, y, expected] of [
    [1, 1, 0, 'tools'],
    [5, 1, -0.99, 'pick'],
    [6, 1, 0, 'axe'],
    [6, 0, 1, undefined],
    [6, 0, 0, undefined],
  ] as const) {
    controls.inject('tools', 1);
    focus.drain(controls, 'pad', (r) => wheel.update(focus, 0, [0, -1], sectors, r));
    wheel.update(focus, time, [0, -1], sectors);
    controls.inject('tools', 0);
    focus.drain(controls, 'pad', (r) =>
      assert.equal(wheel.update(focus, time, [x, y], sectors, r)?.action, expected),
    );
  }
  const harbor: GridFrame = JSON.parse(
    readFileSync('packages/library/sdk/bevy/examples/harbor.json', 'utf8'),
  ).grid;
  const chest = { resource: 'chest', generation: 1 };
  const stores = new ContainerPair('quay', { ...chest, resource: 'bag' }, chest);
  for (const [tick, control, action] of [
    [1, 'stock', 'secondary'],
    [2, 'bag', 'primary'],
  ] as const) {
    const step = stores.step(
      {
        ...harbor,
        tick,
        viewport: { ...harbor.viewport, scale: tick },
        events: [
          { kind: 'focus', control },
          { kind: 'action', device: 'local', edge: tick, action, phase: 'activate' },
        ],
      },
      chest,
    );
    assert.deepEqual(step.consumed, [action]);
    assert.equal(step.presentation.focus, control);
    if (tick === 1) assert.equal(step.presentation.ghost?.quantity, 4);
    else
      assert.deepEqual(step.requests, [
        {
          ...chest,
          kind: 'commit',
          view: 'quay',
          requestId: 1,
          slot: 'stock',
          expectedRevision: 1,
          command: {
            kind: 'transfer',
            legs: [{ endpoint: harbor.snapshot[1]!.endpoint, operation: 'move', quantity: 4 }],
          },
        },
      ]);
  }
  const queue = new CraftQueue('forge');
  const station = {
    endpoint: { resource: 'kiln', generation: 1, slot: 'queue', revision: 3 },
    recipes: [],
    jobs: [{ id: 'j', recipe: 'pot', start: 10, finish: 30, cancellable: true }],
  };
  const cancel = { kind: 'cancel', job: 'j' } as const;
  assert.equal(queue.step(1, station, 20, 1, [], cancel).jobs[0].remaining, 10);
  const late = {
    kind: 'result',
    view: 'forge',
    requestId: 1,
    resource: 'kiln',
    generation: 1,
    status: 'refused',
  } as const;
  const done = queue.step(2, station, 40, 1, [late, late], cancel);
  assert.deepEqual([done.results.length, done.requests.length, done.jobs[0].remaining], [1, 0, 0]);
  const feedback = new Feedback(50);
  const viewport = {
    width: 320,
    height: 480,
    scale: 1,
    insets: [8, 12, 8, 16] as const,
  };
  for (const id of [2, 1, 2]) feedback.pickup(id, 0, 'ore', 1);
  feedback.hit(3, 0, [-1, 1], 1);
  const alerts = [{ id: 'air', priority: 2, stack: 1, expires: 2 }];
  const hud = (tick: number, yaw = 0) =>
    feedback.present({
      tick,
      viewport,
      yaw,
      status: alerts,
      health: 1,
      threshold: 0.2,
    });
  assert.equal(hud(1).pickups[0].stack, 2);
  assert.equal(hud(1).status.length, 1);
  assert.equal(hud(2).status.length, 0);
  assert.ok(hud(2).hits[0].x < 160 && hud(2, Math.PI).hits[0].x > 160);
  feedback.dispose();
  assert.equal(hud(3).pickups.length, 0);
  const rig = new GameplayView('scout', {
    minPitch: -1.5,
    maxPitch: 1.5,
    minDistance: 1,
    maxDistance: 8,
    headRadius: 0.5,
  });
  const lens = new THREE.PerspectiveCamera(60, 2, 0.1);
  // A wall on the arm stops the shoulder camera. Above, only its own place has to be clear.
  for (const [mode, cut, x] of [
    ['shoulder', true, 2.82],
    ['shoulder', false, 2.82],
    ['overhead', true, 5],
  ] as const) {
    const pose = rig.update(
      lane,
      lens,
      {
        mode,
        pivot: [1, 1, 0.5],
        yaw: Math.PI / 2,
        pitch: 0,
        distance: 4,
        shoulder: 0,
        aim: 0,
        fov: 60,
        aimFov: 40,
      },
      0.02,
    );
    assert.equal(pose?.cameraCut, cut);
    assert.equal(pose?.occluded, mode === 'overhead');
    assert.ok(Math.abs(lens.position.x - x) < 0.02);
  }
  sim.dispose();
  assert.equal(motor.motion, undefined);
  const { rule, cases } = vectors.sound;
  for (const { name, heard, plays } of cases) {
    assert.equal(spec.regionalSoundHolds(rule as spec.RegionalSoundRule, heard), plays, name);
  }
  await residency(vectors.residency);
  await residency(vectors.residency, '0/0/0');
  await furnishing(vectors.residency);
  banked();
  buried();
  const chestPath = 'std/asset/furniture/spruce_chest';
  const kit = KIT.replace('export prop', `export prop chest = "${chestPath}"; export prop`);
  const crates = 'populate crates { along = main; use = k.chest; count = 1; }';
  const village = WORLD.replace('preview gate', crates + ' preview gate');
  const workspace = openWorkspace(regionalSource({ 'a/kit.ashfox': kit, 'a/w.ashfox': village }));
  const file = virtualLibraryLogicalPath(chestPath);
  const crate = workspace.compile(file);
  assert.equal(crate.kind, 'model');
  const { input, plan, scene, world } = deliveryWorld(village, kit, (path) =>
    path === file ? crate.product.model : post,
  );
  const cache = regionalCache(createDiskCache(root, 'memory', { noCache: true }));
  const archetypeOf = (id: string) =>
    id === 'kit.chest' ? regionalModel(cache, crate, false) : world.archetypeOf(id);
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
  const build = compiler.buildBlockHost({ ...world, archetypeOf }, () => ({
    kind: 'structure',
    product: kilnStructure.structure,
    modelSources: kilnStructure.modelSources,
  }));
  const first = await publishRegional(root, build.outputs);
  const { header, tiles: kept, halls, text } = checkDelivery(first.directory, plan);
  const edits = await spec.RegionalEdits.open('w', 1, text, kept.size, first.writtenBytes);
  {
    const live = await openRegionalSource('current.json', {
      fetchFn: async (url) => new Response(readFileSync(join(root, String(url)))),
    });
    const blocks = new RegionalSpatial(live, 'w');
    const signal = new AbortController().signal;
    const budget = first.writtenBytes;
    const overlay = await live.edits('w', blocks.revision.generation, budget, signal);
    const editor = await build.open('w', blocks.revision.generation, budget);
    const at = plan.zones[0]!.structures[1]!;
    const placement = halls.find((p) => p.id === at.id)!;
    const base = live.index.header.archetypes[placement.archetype]!;
    const { x, y, z } = at.origin;
    await blocks.load(Math.floor(x / header.tileBlocks), Math.floor(z / header.tileBlocks));
    const wall = {
      origin: [x - 4, y / 2 + 1.5, z + 4.5],
      probe: { kind: 'point' },
      path: { kind: 'cast', direction: [1, 0, 0], travel: 4 },
      limit: 4,
    } as const;
    const host = { limit: 2, permit: () => true, occupants: () => [] };
    const firstCut = new Map<string, string>();
    for (const [n, offset] of [4, 5, 5, 4].entries()) {
      const action = n < 2 ? ('break' as const) : ('place' as const);
      const cell = [x - 2, y / 2 + 1, z + offset] as const;
      const changes = [{ cell, action, material: 'bricks' }];
      const command = { expected: blocks.revision, commandId: String(n), changes };
      const slot = header.archetypes.length + (n % 2);
      if (!n) await assert.rejects(editor.prepare(command, AbortSignal.abort()));
      const product = await editor.prepare(command);
      assert.throws(() => editor.discard({ ...command, commandId: 'other' }, 'rejected'));
      await assert.rejects(editor.prepare(command));
      const prepare = (reply = product) => blocks.prepareBlocks(command, reply, host, budget);
      if (!n) {
        for (const file of base.files.filter((f) => f.role.endsWith('.glb')))
          captureQuads(base, readFileSync(join(first.directory, file.path)));
        for (const geometry of [{}, undefined]) {
          const { bytes } = liveQuads(product.placements[0]!, base, base, geometry, base.bounds);
          const size = new DataView(bytes.buffer).getUint32(0, true);
          const { runs } = JSON.parse(new TextDecoder().decode(bytes.slice(4, 4 + size)));
          const roles = new Set();
          for (const run of runs) {
            roles.add(run.role);
            assert.deepEqual([run.removed, run.indices, run.vertices], [[0, run.count], 0, 0]);
          }
          assert.deepEqual(roles, new Set(geometry ? ['exterior', 'interior'] : []));
        }
      }
      const wrong = { ...product.placements[0]!, placement: at.id + '-other' };
      for (const { key, bytes } of product.completed) {
        const record = product.records.find((r) => spec.regionalChunkKey('w', r) === key)!;
        const prior = overlay.tile(key)!;
        assert.equal(record.sections.placements?.sha256, prior.sections.placements?.sha256);
        // Restoring the second column must reproduce the first cut across the
        // seam, including light in leaves that do not own this placement.
        if (n === 0) firstCut.set(key, record.pack.sha256);
        if (n === 2 && firstCut.has(key)) assert.equal(record.pack.sha256, firstCut.get(key));
        if (n === 3) {
          const authored = kept.get(spec.regionalTileKey(record.level, record.x, record.z))!;
          for (const [role, section] of Object.entries(authored.sections))
            assert.equal(record.sections[role]?.sha256, section.sha256, role);
        }
        assert.equal(bytes.length === 0, JSON.stringify(prior) === JSON.stringify(record));
        if (bytes.length && overlay.payload(key)) {
          const changed = Object.entries(record.sections).filter(
            ([role, section]) => prior.sections[role]?.sha256 !== section.sha256,
          );
          assert.equal(
            bytes.length,
            changed.reduce((sum, [, section]) => sum + section.length, 0),
          );
        }
      }
      const empty = product.completed.map((c) => ({ ...c, bytes: new Uint8Array() }));
      const corrupt = structuredClone(product.placements);
      corrupt[0]!.files.at(-1)!.fill(0);
      for (const invalid of [
        { placements: [wrong] },
        { placements: corrupt },
        { completed: [] },
        { completed: empty },
      ])
        assert.deepEqual((await prepare({ ...product, ...invalid }))(), { failure: 'unavailable' });
      if (!n) {
        const completed = product.completed.filter((_, i) => !product.records[i]!.level);
        const records = product.records.filter((r) => !r.level);
        assert.deepEqual((await prepare({ ...product, records, completed }))(), {
          failure: 'unavailable',
        });
      }
      const commit = await prepare();
      assert.deepEqual((await prepare())(), { failure: 'unavailable' });
      assert.equal(blocks.query(wall).status, n === 0 ? 'hit' : 'miss');
      const receipt = commit();
      nav.advance(blocks, 0);
      assert.deepEqual(receipt, { command, revision: product.ticket });
      assert.ok('revision' in receipt);
      assert.throws(() => editor.confirm({ command, revision: command.expected }));
      if (!n) {
        editor.discard(command, 'uncertain');
        await assert.rejects(editor.prepare(command));
        assert.throws(() => editor.confirm(receipt));
        editor.resynchronise(receipt);
      } else editor.confirm(receipt);
      assert.deepEqual(editor.state.revision, blocks.revision);
      assert.throws(() => editor.confirm(receipt));
      await assert.rejects(editor.prepare({ ...command, commandId: 'old' }));
      assert.deepEqual(commit(), { failure: 'stale' });
      assert.equal(blocks.query(wall).status, n === 3 ? 'hit' : 'miss');
      assert.equal(live.index.header.archetypes[placement.archetype], base);
      const design = live.index.header.archetypes[slot]!;
      const restored = design.files.every((f, i) => f.sha256 === base.files[i]!.sha256);
      assert.equal(restored, n === 3);
      const payload = product.placements[0]!.files;
      assert.ok(payload.at(-1)!.length);
      assert.equal(
        payload.slice(0, -1).every((f) => !f.length),
        restored,
      );
      const holes = design.interior!.rooms.flatMap((r) => r.openings);
      assert.equal(
        holes.some((o) => o.id === 'north_arch_4_4_2'),
        n !== 3,
      );
    }
    editor.close();
    blocks.dispose();
    live.residency.dispose();
  }
  const columns = [[-1, -1]] as const;
  const keys = edits.dependencies(columns);
  assert.deepEqual(keys.slice(0, 4), ['w/0/-1/-1', 'w/0/-1/0', 'w/0/0/-1', 'w/0/0/0']);
  const records = keys.map((key) => edits.tile(key)!);
  const ticket = { ...edits.revision, revision: 1 };
  const replies = records
    .map((record) => ({
      ticket: { ...ticket },
      key: spec.regionalChunkKey('w', record),
      bytes: readFileSync(join(first.directory, record.pack.path)),
    }))
    .reverse();
  const prepare = () => edits.prepare(ticket, columns, records, replies);
  await assert.rejects(edits.prepare(ticket, columns, records, replies.slice(1)));
  const reply = replies[0]!;
  reply.ticket.generation--;
  await assert.rejects(prepare());
  reply.ticket.generation++;
  reply.bytes[0]! ^= 1;
  await assert.rejects(prepare());
  reply.bytes[0]! ^= 1;
  const reuse = replies.map((c) => ({ ...c, bytes: new Uint8Array() }));
  const retained = await edits.prepare(ticket, columns, records, reuse);
  const swap = await prepare();
  assert.equal(edits.revision.revision, 0);
  assert.deepEqual(
    swap().map((d) => d.key),
    keys,
  );
  assert.throws(swap);
  assert.throws(retained);
  assert.equal(
    (await publishRegional(root, { edits, sourceRevision: header.revision })).generation,
    first.generation,
  );
  const finestTile = [...kept.values()].find((tile) => tile.level === 0)!;
  const parent = [...kept.values()].find(
    (tile) => tile.level === 1 && tile.wayEdgeErrorBlocks === -1,
  );
  assert.ok(parent, 'the mixed street grid must retain its children');
  for (const [tile, error] of [
    [finestTile, 1],
    [parent, 3],
    [parent, -2],
  ] as const) {
    const line = JSON.stringify({ ...tile, wayEdgeErrorBlocks: error });
    assert.throws(() => spec.readRegionalLine(line), /way edge error/);
  }
  const hall = header.archetypes.find((a) => a.id === 'kit.hall')!;
  const inside = hall.interior!;
  const reject = (record: object, wrong: unknown, path: RegExp) => {
    const line = JSON.stringify(header, (_, value) => (value === record ? wrong : value));
    assert.throws(() => spec.readRegionalHeader(line), path);
  };
  const room = inside.rooms.find((r) => r.emitters.some((e) => !e.defaultOn))!;
  const opening = room.openings.find((o) => o.kind === 'door')!;
  const [doorLeaf] = hall.leaves!;
  assert.deepEqual(opening.leafIds, [doorLeaf!.id]);
  reject(opening, { ...opening, leafIds: [] }, /leaf binding/);
  reject(hall, { ...hall, leaves: [doorLeaf, doorLeaf] }, /invalid leaf/);
  const [x, y, z, u, v] = opening.rect;
  for (const [degrees, travel] of [
    [0, 0],
    [30, 0],
    [45, 0],
    [90, 0],
    [0, 8],
  ] as const) {
    const angle = (degrees * Math.PI) / 180,
      c = Math.cos(angle),
      s = Math.sin(angle);
    const pose = {
      origin: [x + travel, y, z],
      basis: [
        [c, 0, -s],
        [0, 1, 0],
        [s, 0, c],
      ],
      boxes: [[0, 0, 0, u - x, v - y, 3]],
    } as const;
    const result = spec.effectiveOpening(opening, new Map([[doorLeaf!.id, pose]]));
    assert.ok(
      Math.abs(result.clearArea - (v - y) * Math.max(travel, (u - x) * (1 - c) - 3 * s)) < 1e-8,
    );
  }
  const off = room.emitters.find((e) => !e.defaultOn)!;
  assert.ok(!initialLights.some((l) => l.id === off.id));
  const light = hall.lights!.find((l) => l.id === off.id)!;
  assert.equal(light?.room, room.id);
  const pendant = initialLights.find((l) => l.id === 'gallery:light:glow')!;
  assert.equal(light.radius, 15);
  assert.equal(light.intensity, 2 * pendant.intensity);
  reject(
    hall.lights!,
    hall.lights!.filter((l) => l !== light),
    /stale emitter/,
  );
  const member = light.members[0]!;
  const prop = inside.props[member.prop!]!;
  assert.equal(light.position[1] - prop.position[1], 13 / 16);
  assert.equal(
    prop.occurrence + ':' + header.archetypes[prop.archetype]!.targets![member.target]!.key,
    off.id,
  );
  const local = hall.targets!.find((t) => t.faces.length)!;
  reject(member, { ...member, prop: inside.props.length }, /invalid light member/);
  reject(light, { ...light, members: [member, member] }, /invalid light member/);
  reject(local, { ...local, faces: [[0, 0, 1, 3]] }, /triangle range/);
  const overlap = [
    [0, 0, 0, 6],
    [0, 0, 3, 3],
  ];
  reject(local, { ...local, faces: overlap }, /unordered/);
  const badJoint = { ...hall, targets: [{ ...local, joints: [0], faces: [], exclude: [] }] };
  assert.throws(() => spec.checkRegionalGeometry(badJoint, false, {}), /joint/);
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
  for (const member of cells) {
    const { faces, exclude } = hall.targets![member.target]!;
    const owner = !group.members.includes(member) || member.id === 'light_7_5_5';
    assert.deepEqual(
      [faces, exclude].map((rs) => rs.reduce((n, r) => n + r[3], 0)),
      [24, owner ? 120 : 0],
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
  const { ground: sample } = exteriorSampler(terrain, plan.summary, 2 * far);
  const at = (n: number, g = sample(far, far, Math.ceil(2 ** n / 2), 0, 2 ** n)) =>
    g.heights.filter((_, i) => !g.waterKind[i]);
  const own = (_: number, i: number) =>
    sampleBaseTicks(far + (i % 64), far + (i >> 6), plan.summary.seed, terrain, []);
  const fine = at(0);
  assert.deepEqual(fine, fine.map(own), 'the finest ring ground lost an octave');
  const relief = [6, 7].map((n) => new Set(at(n)).size > 1);
  assert.deepEqual(relief, [true, false], 'octaves of a coarse ring tile');
  for (const { files: own, lights } of insides(first.directory, text, header))
    assert.deepEqual(
      [own.map(({ role }) => role), lights],
      [['exterior.glb', 'spatial.json'], undefined],
    );
  bricksInWindow();
  await readBack(root);
  await hosted(root);
};

registerTest(withDelivery(run));
