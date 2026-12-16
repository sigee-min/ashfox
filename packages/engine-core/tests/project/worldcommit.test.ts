import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as THREE from 'three';
import {
  createAshfoxRuntime,
  getWorldLighting,
  type AshfoxWorldHandle,
} from '../../../../packages/library/sdk/three/adapters/v185';

const MANIFEST = {
  schemaVersion: 1,
  id: 'commit_world',
  size: 128,
  chunkSize: 64,
  chunksPerAxis: 2,
  seaLevel: 0,
  heightMin: 0,
  heightMax: 16,
  horizonFile: 'world_horizon.glb',
  heightBin: {
    layout: 'column_top_u16',
    samplesPerAxis: 2,
    spacing: 32,
    decodeMin: 0,
    decodeMax: 16,
  },
  chunks: [
    { cx: 0, cz: 0 },
    { cx: 1, cz: 0 },
    { cx: 0, cz: 1 },
    { cx: 1, cz: 1 },
  ],
};

interface ScheduledLoad {
  readonly world: AshfoxWorldHandle;
  readonly load: Promise<unknown>;
  readonly abort: () => void;
  readonly dispose: () => void;
  readonly releases: () => number;
  readonly mountCount: () => number;
  readonly runFrame: () => Promise<void>;
}

const withScheduledLoad = async (
  onChunkMount: (count: number) => number,
  verify: (scheduled: ScheduledLoad) => Promise<void>,
): Promise<void> => {
  const controller = new AbortController();
  let releases = 0;
  const frames: FrameRequestCallback[] = [];
  const caf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    configurable: true,
    value: () => frames.splice(0),
  });
  const raf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (callback: FrameRequestCallback) => frames.push(callback),
  });
  let now = 0;
  const clock = mock.method(performance, 'now', () => now);
  let mounted = 0;
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    fetchFn: async (url) =>
      String(url).endsWith('.height.bin')
        ? new Response(null, { status: 404 })
        : Response.json(MANIFEST),
    loader: {
      loadAsync: async (url: string) => {
        const scene = new THREE.Group();
        if (url.includes('/chunks/')) {
          const mesh = new THREE.Mesh();
          mesh.geometry.addEventListener('dispose', () => {
            releases++;
          });
          scene.add(mesh);
        }
        return { scene, animations: [] } as never;
      },
    },
  });
  try {
    const world = await runtime.loadWorld('https://example.test/commit.world.json', {
      signal: controller.signal,
      streamSidecars: false,
      enableAtmosphere: false,
      enablePost: false,
    });
    const origAdd = world.root.add.bind(world.root);
    world.root.add = (...objects: THREE.Object3D[]) => {
      for (const obj of objects) {
        if (obj.name.startsWith('c_')) {
          mounted += 1;
          now += onChunkMount(mounted);
        }
      }
      return origAdd(...objects);
    };
    const load = Promise.all(world.manifest.chunks.map((c) => world.loadChunk(c.cx, c.cz)));
    await verify({
      world,
      load,
      abort: () => controller.abort(),
      dispose: () => runtime.dispose(),
      releases: () => releases,
      mountCount: () => mounted,
      runFrame: async () => {
        await nextTurn();
        assert.equal(frames.length, 1, 'exactly one frame is scheduled');
        frames.shift()!(now);
      },
    });
    assert.equal(frames.length, 0, 'the load leaves no pending commit frame');
  } finally {
    runtime.dispose();
    clock.mock.restore();
    if (caf) Object.defineProperty(globalThis, 'cancelAnimationFrame', caf);
    else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
    if (raf) Object.defineProperty(globalThis, 'requestAnimationFrame', raf);
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
  }
};

const settlesThisTurn = <T>(result: Promise<T>): Promise<T> =>
  Promise.race([
    result,
    nextTurn().then(() => assert.fail('the final commit frame did not settle the load')),
  ]);

const testFailedCommit = async (): Promise<void> => {
  const failure = new Error('chunk mount failed');
  await withScheduledLoad(
    (count) => {
      if (count === 3) throw failure;
      return 0;
    },
    async ({ world, load, mountCount, dispose, runFrame }) => {
      const rejection = assert.rejects(load, (error) => error === failure);
      await runFrame();
      assert.equal(mountCount(), 2);
      assert.ok(getWorldLighting(world.root), 'the partial world has live lighting');
      await runFrame();
      await settlesThisTurn(rejection);
      assert.equal(mountCount(), 3, 'the failing frame stops before mounting another chunk');
      dispose();
      assert.equal(getWorldLighting(world.root), undefined, 'dispose clears world lighting');
    },
  );
};

const testCommitBudgets = async (): Promise<void> => {
  await withScheduledLoad(
    (count) => (count === 1 ? 2.5 : 0),
    async ({ load, mountCount, runFrame }) => {
      await runFrame();
      assert.equal(mountCount(), 1, 'elapsed time defers the second chunk');
      await runFrame();
      assert.equal(mountCount(), 3, 'a fast frame still caps commits at two chunks');
      await runFrame();
      await settlesThisTurn(load);
      assert.equal(mountCount(), 4, 'the last frame mounts the remaining chunk');
    },
  );
};

const testAbort = async () => {
  await withScheduledLoad(
    () => 0,
    async ({ world, load, abort, dispose, mountCount, releases }) => {
      await nextTurn();
      abort();
      dispose();
      await settlesThisTurn(load);
      assert.equal(mountCount(), 0);
      assert.equal(releases(), 4);
      assert.equal(getWorldLighting(world.root), undefined);
    },
  );
};

const testAbortDuringManifestLoad = async () => {
  const controller = new AbortController();
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    fetchFn: async (_url, init) => {
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    },
    loader: {
      loadAsync: async () => ({ scene: new THREE.Group(), animations: [] }) as never,
    },
  });
  try {
    const pending = runtime.loadWorld('https://example.test/commit.world.json', {
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  } finally {
    runtime.dispose();
  }
};

const testIndependentRoots = async () => {
  const manifest = {
    ...MANIFEST,
    size: 192,
    chunksPerAxis: 3,
    chunks: Array.from({ length: 9 }, (_, i) => ({ cx: 2 - (i % 3), cz: 2 - Math.floor(i / 3) })),
  };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  let freed = 0;
  const makeRuntime = () =>
    createAshfoxRuntime({
      scene: new THREE.Scene(),
      fetchFn: async (url) =>
        String(url).endsWith('.height.bin')
          ? new Response(null, { status: 404 })
          : Response.json(manifest),
      loader: {
        loadAsync: async (url: string) => {
          const scene = new THREE.Group();
          if (url.includes('/chunks/')) {
            started.push(url.split('/').pop()!);
            await gate;
            const mesh = new THREE.Mesh();
            mesh.geometry.addEventListener('dispose', () => {
              freed++;
            });
            scene.add(mesh);
          }
          return { scene, animations: [] } as never;
        },
      },
    });
  const rtA = makeRuntime();
  const rtB = makeRuntime();
  try {
    const url = 'https://example.test/grid.world.json';
    const worldA = await rtA.loadWorld(url, {
      streamSidecars: false,
      enableAtmosphere: false,
      enablePost: false,
    });
    const worldB = await rtB.loadWorld(url, {
      streamSidecars: false,
      enableAtmosphere: false,
      enablePost: false,
    });
    const pA = worldA.streamAround(new THREE.Vector3(), 200);
    const pB1 = worldB.streamAround(new THREE.Vector3(), 200);
    const pB2 = worldB.streamAround(new THREE.Vector3(), 200);
    assert.equal(started.length, 8, 'four concurrent decode slots per world');
    rtA.dispose();
    release();
    await Promise.all([pA, pB1, pB2]);
    await nextTurn();
    assert.equal(freed, 4, 'disposed world releases late decodes once');
    assert.equal(started.length, 13, 'disposed queue never starts; repeated requests coalesce');
    assert.equal(worldB.getLoadedChunks().length, 9);
    rtB.dispose();
    assert.equal(freed, 13);
  } finally {
    rtA.dispose();
    rtB.dispose();
  }
};

const run = async (): Promise<void> => {
  await testIndependentRoots();
  await testAbortDuringManifestLoad();
  await testAbort();
  await testFailedCommit();
  await testCommitBudgets();
  console.log('worldStream scheduled commit tests passed');
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
