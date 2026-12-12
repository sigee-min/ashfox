import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as THREE from 'three';
import { getWorldLighting } from '../../../../packages/library/sdk/three/core/worldLights';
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
  readonly mountCount: () => number;
  readonly root: () => THREE.Group;
  readonly runFrame: () => Promise<void>;
}

const withScheduledLoad = async (
  onChunkMount: (count: number) => number,
  verify: (scheduled: ScheduledLoad) => Promise<void>,
): Promise<void> => {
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
      loadGlb: async (url) => {
        const scene = new THREE.Group();
        if (url.includes('/chunks/')) {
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

const run = async (): Promise<void> => {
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
