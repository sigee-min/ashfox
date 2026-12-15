import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as THREE from 'three';
import { getWorldLighting } from '../../../../packages/library/sdk/three/core/worldLights';
import { disposeGlbTree } from '../../../render-core/src/glbLoad';
import { loadWorldFromManifestUrl } from '../../../render-core/src/worldLoader';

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
  readonly load: ReturnType<typeof loadWorldFromManifestUrl>;
  readonly abort: () => void;
  readonly releases: () => number;
  readonly mountCount: () => number;
  readonly root: () => THREE.Group;
  readonly runFrame: () => Promise<void>;
}

const withScheduledLoad = async (
  onChunkMount: (count: number) => number,
  verify: (scheduled: ScheduledLoad) => Promise<void>,
): Promise<void> => {
  const controller = new AbortController();
  let releases = 0;
  const caf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    configurable: true,
    value: () => frames.splice(0),
  });
  const frames: FrameRequestCallback[] = [];
  const raf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (callback: FrameRequestCallback) => frames.push(callback),
  });
  const fetchMock = mock.method(globalThis, 'fetch', async (url: string) =>
    url.endsWith('.height.bin') ? new Response(null, { status: 404 }) : Response.json(MANIFEST),
  );
  let now = 0;
  const clock = mock.method(performance, 'now', () => now);
  let partialRoot: THREE.Group | undefined;
  let mounted = 0;
  try {
    const load = loadWorldFromManifestUrl('https://example.test/commit.world.json', {
      signal: controller.signal,
      loadGlb: async (url) => {
        const scene = new THREE.Group();
        if (url.includes('/chunks/')) {
          const mesh = new THREE.Mesh();
          mesh.geometry.addEventListener('dispose', () => {
            releases++;
          });
          scene.add(mesh);
          scene.addEventListener('added', () => {
            mounted += 1;
            now += onChunkMount(mounted);
          });
        }
        return { scene };
      },
      onPartialMount: (root) => {
        partialRoot = root;
      },
    });
    await verify({
      load,
      abort: () => controller.abort(),
      releases: () => releases,
      mountCount: () => mounted,
      root: () => {
        assert.ok(partialRoot, 'the base scene is mounted');
        return partialRoot;
      },
      runFrame: async () => {
        await nextTurn();
        assert.equal(frames.length, 1, 'exactly one frame is scheduled');
        frames.shift()!(now);
      },
    });
    assert.equal(frames.length, 0, 'the load leaves no pending commit frame');
  } finally {
    clock.mock.restore();
    fetchMock.mock.restore();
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
    async ({ load, mountCount, root, runFrame }) => {
      const rejection = assert.rejects(load, (error) => error === failure);
      await runFrame();
      assert.equal(mountCount(), 2);
      assert.ok(getWorldLighting(root()), 'the partial world has live lighting');
      await runFrame();
      await settlesThisTurn(rejection);
      assert.equal(mountCount(), 3, 'the failing frame stops before mounting another chunk');
      assert.equal(getWorldLighting(root()), undefined, 'loader failure disposes world lighting');
    },
  );
};

const testCommitBudgets = async (): Promise<void> => {
  await withScheduledLoad(
    (count) => (count === 1 ? 2.5 : 0),
    async ({ load, mountCount, root, runFrame }) => {
      await runFrame();
      assert.equal(mountCount(), 1, 'elapsed time defers the second chunk');
      await runFrame();
      assert.equal(mountCount(), 3, 'a fast frame still caps commits at two chunks');
      await runFrame();
      await settlesThisTurn(load);
      assert.equal(mountCount(), 4, 'the last frame mounts the remaining chunk');
      getWorldLighting(root())?.dispose();
    },
  );
};

const testAbort = async () => {
  await withScheduledLoad(
    () => 0,
    async ({ load, abort, mountCount, releases, root }) => {
      const rejected = assert.rejects(load, { name: 'AbortError' });
      await nextTurn();
      abort();
      await settlesThisTurn(rejected);
      assert.equal(mountCount(), 0);
      assert.equal(releases(), 4);
      assert.equal(getWorldLighting(root()), undefined);
    },
  );
};

const testIndependentRoots = async () => {
  const manifest = {
    ...MANIFEST,
    size: 192,
    chunksPerAxis: 3,
    chunks: Array.from({ length: 9 }, (_, i) => ({ cx: 2 - (i % 3), cz: 2 - Math.floor(i / 3) })),
  };
  const fetchMock = mock.method(globalThis, 'fetch', async (url: string) =>
    url.endsWith('.height.bin') ? new Response(null, { status: 404 }) : Response.json(manifest),
  );
  const controller = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  let freed = 0;
  let mounted = 0;
  const loadGlb = async (url: string) => {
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
    return { scene };
  };
  try {
    const url = 'https://example.test/grid.world.json';
    const initial = loadWorldFromManifestUrl(url, {
      loadGlb,
      signal: controller.signal,
      camera: new THREE.PerspectiveCamera(),
    });
    const rejected = assert.rejects(initial, { name: 'AbortError' });
    const { scene } = await loadWorldFromManifestUrl(url, {
      loadGlb,
      focus: new THREE.Vector3(500, 0, 500),
      viewRadius: 100,
    });
    const handle = scene.userData.__ashfoxChunkStreamer;
    const request = () =>
      handle.requestInRadius(new THREE.Vector3(), () => {
        mounted++;
      });
    request();
    request();
    assert.deepEqual(
      started,
      [
        'c_1_1.glb',
        'c_1_0.glb',
        'c_0_1.glb',
        'c_2_1.glb',
        'c_0_0.glb',
        'c_1_0.glb',
        'c_2_0.glb',
        'c_0_1.glb',
      ],
      'four per root, bearing then row/column ties, indexed camera order',
    );
    controller.abort();
    release();
    await settlesThisTurn(rejected);
    await nextTurn();
    assert.equal(freed, 4, 'late initial results released once');
    assert.equal(started.length, 13, 'aborted queue never starts; repeated requests coalesce');
    assert.equal(mounted, 9);
    assert.equal(handle.activeKeys.size, 9);
    disposeGlbTree(scene);
    assert.equal(freed, 13);
  } finally {
    fetchMock.mock.restore();
  }
};

const run = async (): Promise<void> => {
  await testIndependentRoots();
  await testAbort();
  await testFailedCommit();
  await testCommitBudgets();
  console.log('worldLoader scheduled commit tests passed');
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
