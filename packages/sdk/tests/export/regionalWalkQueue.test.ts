import { STOCK_QUALITY } from '../../../library/sdk/spec/quality';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as THREE from 'three';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { decodeVoxelRayPayload, traceVoxelDdaCpu } from '../../../library/sdk/spec/voxelGi';
import vectors from '../../../library/sdk/spec/regionalVectors.json';
import { createRegionalDraw } from '../../../library/sdk/three/core/regionalDraw';
import { RegionalLinkError } from '../../../library/sdk/three/core/regionalPrograms';
import { createRegionalShore } from '../../../library/sdk/three/core/regionalShore';
import { createRegionalStream } from '../../../library/sdk/three/core/regionalStream';
import { VoxelRayGridResidency } from '../../../library/sdk/three/core/voxelGi/rayGrid';
import { regionalTile } from '../../../engine-core/src/compiler/world/regional';
import * as delivery from '../../../engine-core/src/export/targets/gltf/world/regional';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { KIT, NEAR, WORLD, deliveryWorld, ready, structureOf } from '../support/regionaldelivery';

// A cut crosses a river and the z = -64 tile edge. Only the connected hollow fills.
const checkHollow = (): void => {
  const hollow = deliveryWorld(
    WORLD.replace('seed = 3', 'seed = 417')
      .replaceAll('192m', '256m')
      .replace(/zone core[^]*?preview/, 'preview')
      .replace(
        'terrain ground {',
        `terrain ground {
    volume pit { op = subtract; low = (37b, -12b, -78b); high = (58b, 25b, -55b); }
    volume dry { op = subtract; low = (33b, -12b, -66b); high = (35b, 25b, -63b); }`,
      ),
    KIT.replace('base = 7m; relief = 10m', 'base = 20m; relief = 1m').replace(
      /landform bay [^}]+}/,
      'landform bay { kind = basin; at = (44m, -30m); radius = 40m; delta = 36m; retain_water = false; }',
    ),
  );
  for (const tz of [-2, -1]) {
    const { terrain: t } = regionalTile(hollow.plan, { tx: 0, tz });
    const i = tz === -2 ? 63 * 64 : 0;
    assert.equal(t.waterKind[i + 33], 0);
    for (let x = 37; x < 58; x++)
      assert.deepEqual(
        [t.heights[i + x], t.waterLevelTicks[i + x], t.waterDistance[i + x]],
        [-24, 8, 0],
      );
  }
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
    const budget = { ...given.budget };
    const near = createRegionalStream(index, host, budget);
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
    const roots = header.roots.length * tileBytes;
    budget.residentBytes = roots - 1;
    near.refreshBudget();
    await near.settle(() => 0);
    assert.equal(near.stats().budgetBlocked, true);
    assert.equal(near.stats().residentBytes, roots);
    assert.equal(near.shown().length, header.roots.length);
    budget.residentBytes = roots;
    near.refreshBudget();
    await near.settle(() => 0);
    assert.equal(near.stats().budgetBlocked, false);
    assert.equal(near.hold(tileBytes), false);
    budget.residentBytes = given.budget.residentBytes;
    near.refreshBudget();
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
    const single = {
      ...index,
      header: {
        ...index.header,
        rootLevel: root.level,
        roots: [[0, 0] as const],
      },
    };
    const rank = (tile: spec.RegionalTileRecord) => tile.level;
    for (const delta of [0, -1]) {
      let facing = false;
      const events: boolean[] = [];
      const view = {
        ...host,
        show: (_: number, on: boolean) => void events.push(on),
      };
      const budget = { ...given.budget, residentBytes: tileBytes + delta };
      const restored = createRegionalStream(single, view, budget);
      await restored.enter(new Set(), () => facing, rank);
      facing = true;
      restored.retarget([0, 0], 0, rank);
      await restored.settle(rank);
      assert.deepEqual(events, delta ? [] : [true]);
      assert.equal(restored.stats().budgetBlocked, !!delta);
      restored.dispose();
      assert.equal(restored.stats().residentBytes, 0);
    }
    let eye = 0;
    const cut = createRegionalStream(index, host, {
      ...given.budget,
      residentBytes: tileBytes,
    });
    await cut.enter(new Set(), (t) => t.x === eye, rank);
    eye = 1;
    cut.retarget([5000, 0], 0, rank);
    await cut.settle(rank);
    assert.deepEqual(cut.shown(), [left]);
    assert.equal(cut.stats().readyForView, false);
    cut.dispose();
    let reads = 0;
    const counted = {
      ...host,
      load: (tile: spec.RegionalTileRecord) => (++reads, host.load(tile)),
    };
    for (eye of [0, 1]) {
      const turn = createRegionalStream(index, counted, given.budget);
      await turn.enter(new Set([left.key]), (t) => t.x === eye, rank);
      turn.retarget([5000, 0], 0, rank);
      await turn.settle(rank);
      assert.equal(turn.shown().length, header.roots.length);
      for (let pass = 0; pass < 2; pass++) {
        eye = 0;
        assert.equal(turn.hold(room + tileBytes), true);
        assert.deepEqual(turn.shown(), [left]);
        eye = 1;
        turn.retarget([5000, 0], 0, rank);
        await turn.settle(rank);
        assert.ok(
          turn.stats().readyForView && turn.stats().residentBytes <= given.budget.residentBytes,
        );
        const settledLoads = reads;
        await turn.settle(rank);
        assert.equal(reads, settledLoads);
        turn.free(room + tileBytes);
      }
      turn.dispose();
    }
    reads = 0;
    const nested = createRegionalStream(single, counted, given.budget);
    const held = room - tileBytes;
    assert.equal(nested.hold(held), true);
    nested.retarget([given.eye[0]!, given.eye[1]!], given.reach);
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

    // Drop two levels without moving the eye, then restore the same refinement demand.
    for (const level of [2, 1, 0]) {
      for (let x = 0; x < 4 >> level; x++)
        for (let z = 0; z < 4 >> level; z++) {
          const key = spec.regionalTileKey(level, x, z);
          keyed.set(key, { ...root, key, level, x, z, children: level ? 15 : 0, errorTicks: 1 });
        }
    }
    const full = 4 ** (root.level + 1);
    const limits = {
      requests: 32,
      uploads: 32,
      requestBytes: full * tileBytes,
      uploadBytes: full * tileBytes,
      residentBytes: full * tileBytes,
    };
    const tree = createRegionalStream(single, counted, limits);
    await tree.settle(rank);
    tree.retarget([0, 0], 999, () => 0);
    await tree.settle(rank);
    const leaves = tree.shown();
    assert.equal(leaves.length, 16);
    assert.equal(tree.stats().residentBytes, keyed.size * tileBytes);
    for (const size of [5, full]) {
      limits.residentBytes = size * tileBytes;
      tree.refreshBudget();
      const before = reads;
      for (let frame = 0; frame < 30; frame++) {
        tree.step(rank);
        for (const { x, z } of leaves)
          assert.equal(
            tree.shown().filter((t) => t.x === x >> t.level && t.z === z >> t.level).length,
            1,
          );
        await nextTurn();
      }
      const { residentBytes, readyForView, budgetBlocked } = tree.stats();
      assert.ok(readyForView && !budgetBlocked && residentBytes <= limits.residentBytes);
      if (size === full) assert.deepEqual(tree.shown(), leaves);
      assert.ok(reads - before < keyed.size, 'reloaded a cover');
    }
    tree.dispose();

    // A room needs the evicted parent, even though the eye still wants all four leaves.
    keyed.set(root.key, { ...root, children: 1, errorTicks: 1 });
    const equal = () => 0;
    const allowance = { ...limits, residentBytes: 8 * tileBytes };
    for (const [end, deadlines] of [
      ['room', [0]],
      ['room', [0, 1000]],
      ['room', [0, 1000, 3000]],
      ['withdraw', [0, 1000]],
      ['link', [0]],
    ] as const) {
      let clock = 0;
      let parents = 0;
      const view = {
        ...host,
        load: async (tile: spec.RegionalTileRecord) => {
          if (tile.level === 1 && ++parents > 1 && parents <= deadlines.length)
            throw new Error('lost');
          return tile;
        },
        linked: () =>
          end === 'link' && parents === 2 ? Promise.reject(new RegionalLinkError()) : undefined,
      };
      const retry = createRegionalStream(single, view, allowance, () => clock);
      await retry.settle(equal);
      retry.retarget([0, 0], 999, equal);
      await retry.settle(equal);
      const fine = retry.shown();
      assert.equal(fine.length, 4);
      assert.equal(retry.hold(tileBytes), true);
      retry.free(tileBytes);
      for (const [i, time] of deadlines.entries()) {
        clock = time;
        assert.equal(retry.hold(2 * tileBytes), 'pending');
        retry.step(equal);
        assert.deepEqual(retry.shown(), fine);
        assert.equal(retry.stats().residentBytes, 5 * tileBytes);
        assert.equal(parents, i + 2);
        const last = i + 1 === deadlines.length;
        if (last && end === 'withdraw') assert.equal(retry.hold(0), true);
        await nextTurn();
        retry.step(equal);
        if (last && end === 'room') {
          assert.deepEqual(retry.shown(), [keyed.get(left.key)]);
          assert.equal(retry.hold(2 * tileBytes), true);
          assert.equal(retry.stats().residentBytes, 4 * tileBytes);
          break;
        }
        await nextTurn();
        clock = last ? 120000 : deadlines[i + 1]! - 1;
        if (!last || end === 'link') assert.equal(retry.hold(2 * tileBytes), false);
        await retry.settle(equal);
        assert.equal(parents, i + 2);
        assert.deepEqual(retry.shown(), fine);
        assert.equal(retry.stats().residentBytes, 5 * tileBytes);
      }
      retry.dispose();
    }
  } else {
    // The other set of children gets the room that the set of the lost tile cannot use.
    const others = ['0/2/0', '0/3/0', '0/2/1', '0/3/1'].filter((key) => !uploads.includes(key));
    assert.deepEqual(others, [], `a lost tile keeps room from the others: ${uploads}`);
  }
};

/** The loaded tile keeps enclosed solids, including the biased origin of a ray. */
const buried = (): void => {
  const bytes = Uint8Array.from(vectors.ray);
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
    const tile = {
      root: new THREE.Group().add(mesh),
      meshes: [mesh],
      tile: { level },
    };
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
    ...STOCK_QUALITY.balanced.rays,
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

/**
 * The walk of the tile tree asks its pool ahead (#3721): the output keeps its order however the
 * pool answers, it holds no more than a bounded number of tiles, and a walk that fails, is
 * cancelled or is left asks for nothing more.
 */
const SIZE = 4;

/** Answers the newest open job first, one per turn; the job numbered `dies` fails. */
const newestFirst = (dies = 0) => {
  const log = { asked: 0, closed: false };
  const poolOf = (context: delivery.RegionalContext) => {
    const open: (() => void)[] = [];
    const answer = (): void => {
      open.pop()!();
      if (open.length > 0) setImmediate(answer);
    };
    const run = (job: delivery.RegionalJob) =>
      new Promise<ReturnType<typeof delivery.runRegionalJob>>((resolve, reject) => {
        const turn = (log.asked += 1);
        open.push(() => {
          if (turn === dies) reject(new Error('worker died'));
          else resolve(delivery.runRegionalJob(structuredClone(job), context));
        });
        assert.ok(open.length <= SIZE, 'more jobs open than the pool has workers');
        if (open.length === 1) setImmediate(answer);
      });
    const close = async (): Promise<void> => {
      log.closed = true;
    };
    return { size: SIZE, run, close };
  };
  return { log, poolOf };
};

const named = (output: spec.RegionalOutput): string => {
  const hash = createHash('sha256');
  for (const chunk of output.kind === 'file' ? output.pieces : [output.bytes]) hash.update(chunk);
  return `${output.kind === 'file' ? output.path : output.kind} ${hash.digest('hex')}`;
};

const run = async (): Promise<void> => {
  await ready();
  checkHollow();
  await residency(vectors.residency);
  await residency(vectors.residency, '0/0/0');
  banked();
  buried();
  bricksInWindow();
  const compact = NEAR.replaceAll('192m', '96m')
    .replace('48m, 30m, 60m', '16m, 30m, 16m')
    .replace('count = 4', 'count = 1');
  const kit = KIT.replace(/landform bay [^}]+}/, '').replace('./kiln.ashfox', './beacon.ashfox');
  const beacon = structureOf('a/beacon.ashfox');
  const { world: base } = deliveryWorld(compact, kit);
  const world = { ...base, archetypeOf: async () => ({ structure: beacon }) };
  let rootLevel = 0;
  const drain = async (outputs: ReturnType<typeof delivery.writeRegional>, into: string[]) => {
    let step = await outputs.next();
    while (!step.done) {
      if (!rootLevel && step.value.kind === 'index')
        ({ rootLevel } = JSON.parse(new TextDecoder().decode(step.value.bytes)) as {
          rootLevel: number;
        });
      into.push(named(step.value));
      step = await outputs.next();
    }
    return step.value;
  };
  const inline: string[] = [];
  await drain(delivery.writeRegional(world), inline);

  const reversed = newestFirst();
  const written: string[] = [];
  const { tiles, marks } = await drain(
    delivery.writeRegional({ ...world, poolOf: reversed.poolOf }),
    written,
  );
  assert.deepEqual(written, inline, 'the order in which jobs are answered reached the output');
  assert.equal(reversed.log.asked, tiles);
  // Asked, waiting to be given out, and built children of the parents on one path to a root.
  assert.ok(marks.inWork <= SIZE && marks.ready! > 1 && marks.ready! <= SIZE + 1);
  assert.ok(marks.kept! <= 3 * rootLevel + 4, `${marks.kept} built tiles kept`);
  assert.ok(marks.tiles <= SIZE + 1 + 3 * rootLevel + 4, `${marks.tiles} tiles held`);

  const quiet = async (log: { asked: number; closed: boolean }, label: string): Promise<void> => {
    const { asked } = log;
    for (let turn = 0; turn < 4 * SIZE; turn += 1) await nextTurn();
    assert.equal(log.asked, asked, `${label}: asked for more`);
    assert.ok(log.closed, `${label}: the pool stayed open`);
    assert.ok(asked < tiles, `${label}: the walk was at its end`);
  };

  const half = tiles >> 1;
  const dying = newestFirst(half);
  const beforeDeath: string[] = [];
  await assert.rejects(
    drain(delivery.writeRegional({ ...world, poolOf: dying.poolOf }), beforeDeath),
    /worker died/,
  );
  assert.deepEqual(beforeDeath, inline.slice(0, beforeDeath.length));
  await quiet(dying.log, 'a failure');

  const cancelled = newestFirst();
  const cancel = new AbortController();
  const outputs = delivery.writeRegional({
    ...world,
    poolOf: cancelled.poolOf,
    signal: cancel.signal,
  });
  await assert.rejects(async () => {
    for await (const _ of outputs) if (cancelled.log.asked >= half) cancel.abort();
  }, /abort/i);
  await quiet(cancelled.log, 'a cancel');

  const left = newestFirst();
  for await (const _ of delivery.writeRegional({
    ...world,
    poolOf: left.poolOf,
  })) {
    if (left.log.asked >= half) break;
  }
  await quiet(left.log, 'a caller that stops early');
  console.log(
    `regional walk queue ok (root ${rootLevel}, ${tiles} tiles, ${JSON.stringify(marks)})`,
  );
};

registerTest(run());
