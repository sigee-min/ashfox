import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createChunkRetryBackoff } from '../../../../packages/render-core/src/chunkBackoff';
import { disposeGlbTree } from '../../../../packages/render-core/src/glbLoad';
import { loadWorldFromManifestUrl } from '../../../../packages/render-core/src/worldLoader';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

interface ChunkStreamerHandle {
  readonly viewRadius: number;
  readonly activeKeys: Set<string>;
  readonly dispose: () => void;
  readonly failureCount: () => number;
  readonly requestInRadius: (
    cameraPos: THREE.Vector3,
    onMounted?: (scene: THREE.Object3D) => void,
  ) => void;
}

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

const testBackoffUnit = (): void => {
  let clock = 10_000;
  const backoff = createChunkRetryBackoff({ baseMs: 1000, maxMs: 5000, now: () => clock });
  assert.equal(backoff.canAttempt('0_0'), true);
  assert.equal(backoff.size(), 0);

  const r1 = backoff.recordFailure('0_0');
  assert.equal(r1.attempts, 1);
  assert.equal(r1.retryAtMs, 11_000);
  assert.equal(backoff.canAttempt('0_0'), false);

  clock = 10_999;
  assert.equal(backoff.canAttempt('0_0'), false);
  clock = 11_000;
  assert.equal(backoff.canAttempt('0_0'), true);

  const r2 = backoff.recordFailure('0_0');
  assert.equal(r2.attempts, 2);
  assert.equal(r2.retryAtMs, 13_000);

  clock = 13_000;
  const r3 = backoff.recordFailure('0_0');
  assert.equal(r3.attempts, 3);
  assert.equal(r3.retryAtMs, 17_000);

  clock = 17_000;
  const r4 = backoff.recordFailure('0_0');
  assert.equal(r4.attempts, 4);
  assert.equal(r4.retryAtMs, 22_000, 'delay capped at maxMs (5000)');

  backoff.recordFailure('1_0');
  assert.equal(backoff.size(), 2);
  backoff.recordSuccess('0_0');
  assert.equal(backoff.size(), 1);
  assert.equal(backoff.canAttempt('0_0'), true);

  backoff.evict('1_0');
  assert.equal(backoff.size(), 0);

  backoff.recordFailure('0_1');
  backoff.recordFailure('1_1');
  assert.equal(backoff.size(), 2);
  backoff.dispose();
  assert.equal(backoff.size(), 0);
};

const testWorldLoaderBackoff = async (): Promise<void> => {
  const manifest = {
    ...WORLD_WIRE_FIXTURE,
    id: 'backoff_world',
    size: 128,
    chunkSize: 64,
    chunksPerAxis: 2,
    chunks: [
      { cx: 0, cz: 0 },
      { cx: 1, cz: 0 },
      { cx: 0, cz: 1 },
      { cx: 1, cz: 1 },
    ],
  };
  let clock = 5000;
  const attempts = new Map<string, number>();
  let shouldFailChunk00 = true;

  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    String(url).endsWith('.world.json')
      ? new Response(JSON.stringify(manifest))
      : String(url).endsWith('.height.bin')
        ? new Response(null, { status: 404 })
        : new Response(new Uint8Array());

  try {
    const farCamera = new THREE.PerspectiveCamera();
    farCamera.position.set(500, 10, 500);
    farCamera.updateMatrixWorld();

    const { scene } = await loadWorldFromManifestUrl('https://example.test/backoff.world.json', {
      camera: farCamera,
      viewRadius: 30,
      now: () => clock,
      loadGlb: async (url) => {
        const key = url.match(/c_(\d+_\d+)\.glb/)?.[1] ?? 'unknown';
        attempts.set(key, (attempts.get(key) ?? 0) + 1);
        if (key === '0_0' && shouldFailChunk00) throw new Error('transient network error');
        if (key === '1_0') throw new Error('persistent 404');
        const group = new THREE.Group();
        group.name = `chunk_${key}`;
        return { scene: group };
      },
    });

    const streamer = scene.userData.__ashfoxChunkStreamer as ChunkStreamerHandle | undefined;
    assert.ok(streamer, 'worldLoader attaches dynamic chunk streamer');
    assert.equal(streamer.failureCount(), 0);

    // Chunk 0_0 covers [-64, 0] x [-64, 0]; center (-32, 0, -32) is within 30m of (-32, 0, -32).
    const nearChunk00 = new THREE.Vector3(-32, 0, -32);
    streamer.requestInRadius(nearChunk00);
    await flushMicrotasks();
    assert.equal(attempts.get('0_0'), 1, 'initial attempt triggered');
    assert.equal(streamer.failureCount(), 1, 'failure recorded');

    // Repeated LOD ticks within the 1000ms backoff window do not re-request.
    for (const dt of [16, 100, 500, 999]) {
      clock = 5000 + dt;
      streamer.requestInRadius(nearChunk00);
    }
    await flushMicrotasks();
    assert.equal(attempts.get('0_0'), 1, 'no retry during first backoff window');

    // At t + 1000ms, retry #2 fires and fails -> next window is 2000ms (until 8000).
    clock = 6000;
    streamer.requestInRadius(nearChunk00);
    await flushMicrotasks();
    assert.equal(attempts.get('0_0'), 2, 'retry fires when first backoff window expires');

    clock = 7500;
    streamer.requestInRadius(nearChunk00);
    await flushMicrotasks();
    assert.equal(attempts.get('0_0'), 2, 'second exponential backoff window blocks early retry');

    // At t = 8000ms, chunk 0_0 recovers -> mounts and clears its backoff entry.
    shouldFailChunk00 = false;
    clock = 8000;
    streamer.requestInRadius(nearChunk00);
    await flushMicrotasks();
    assert.equal(attempts.get('0_0'), 3, 'retry succeeds after second backoff window');
    assert.equal(streamer.activeKeys.has('0_0'), true, 'chunk marked active on success');
    assert.equal(streamer.failureCount(), 0, 'failure entry cleared on success');

    // Chunk 1_0 covers [0, 64] x [-64, 0]; fail it then move far away to verify eviction pruning.
    const nearChunk10 = new THREE.Vector3(32, 0, -32);
    streamer.requestInRadius(nearChunk10);
    await flushMicrotasks();
    assert.equal(attempts.get('1_0'), 1);
    assert.equal(streamer.failureCount(), 1, 'chunk 1_0 failure tracked');

    streamer.requestInRadius(new THREE.Vector3(500, 0, 500));
    assert.equal(streamer.failureCount(), 0, 'evicted out-of-radius chunk pruned from backoff map');

    // Fail chunk 1_0 again, then disposeGlbTree clears backoff map and disables future requests.
    clock = 10_000;
    streamer.requestInRadius(nearChunk10);
    await flushMicrotasks();
    assert.equal(streamer.failureCount(), 1);

    disposeGlbTree(scene);
    assert.equal(streamer.failureCount(), 0, 'disposeGlbTree clears backoff map');
    clock = 100_000;
    streamer.requestInRadius(nearChunk10);
    await flushMicrotasks();
    assert.equal(attempts.get('1_0'), 2, 'disposed streamer ignores subsequent requests');
  } finally {
    globalThis.fetch = oldFetch;
  }
};

const run = async (): Promise<void> => {
  testBackoffUnit();
  await testWorldLoaderBackoff();
  console.log('worldLoader chunk backoff tests passed');
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
