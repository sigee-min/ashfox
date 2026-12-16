import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const testWorldStreamBackoff = async (): Promise<void> => {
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

  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    fetchFn: async (url) =>
      String(url).endsWith('.world.json')
        ? new Response(JSON.stringify(manifest))
        : new Response(null, { status: 404 }),
    loader: {
      loadAsync: async (url: string) => {
        const key = url.match(/c_(\d+_\d+)\.glb/)?.[1] ?? 'unknown';
        attempts.set(key, (attempts.get(key) ?? 0) + 1);
        if (key === '0_0' && shouldFailChunk00) throw new Error('transient network error');
        if (key === '1_0') throw new Error('persistent 404');
        const group = new THREE.Group();
        group.name = `chunk_${key}`;
        return { scene: group, animations: [] } as never;
      },
    },
  });

  try {
    const world = await runtime.loadWorld('https://example.test/backoff.world.json', {
      now: () => clock,
      streamSidecars: false,
      enableAtmosphere: false,
      enablePost: false,
    });

    // Chunk 0_0 covers [-64, 0] x [-64, 0]; center (-32, 0, -32) is within 30m.
    const nearChunk00 = new THREE.Vector3(-32, 0, -32);
    await world.streamAround(nearChunk00, 30);
    assert.equal(attempts.get('0_0'), 1, 'initial attempt triggered');

    // Repeated ticks within the 1000ms backoff window do not re-request.
    for (const dt of [16, 100, 500, 999]) {
      clock = 5000 + dt;
      await world.streamAround(nearChunk00, 30);
    }
    assert.equal(attempts.get('0_0'), 1, 'no retry during first backoff window');

    // At t + 1000ms, retry #2 fires and fails -> next window is 2000ms (until 8000).
    clock = 6000;
    await world.streamAround(nearChunk00, 30);
    assert.equal(attempts.get('0_0'), 2, 'retry fires when first backoff window expires');

    clock = 7500;
    await world.streamAround(nearChunk00, 30);
    assert.equal(attempts.get('0_0'), 2, 'second exponential backoff window blocks early retry');

    // At t = 8000ms, chunk 0_0 recovers -> mounts and clears its backoff entry.
    shouldFailChunk00 = false;
    clock = 8000;
    await world.streamAround(nearChunk00, 30);
    assert.equal(attempts.get('0_0'), 3, 'retry succeeds after second backoff window');
    assert.equal(
      world.getLoadedChunks().some((c) => c.cx === 0 && c.cz === 0),
      true,
      'chunk mounted on recovery',
    );

    // Chunk 1_0 covers [0, 64] x [-64, 0]; fail it then move far away to verify eviction pruning.
    const nearChunk10 = new THREE.Vector3(32, 0, -32);
    await world.streamAround(nearChunk10, 30);
    assert.equal(attempts.get('1_0'), 1);

    await world.streamAround(new THREE.Vector3(500, 0, 500), 30);

    // Revisit before the old retry deadline. Eviction must make the attempt eligible immediately.
    await world.streamAround(nearChunk10, 30);
    assert.equal(attempts.get('1_0'), 2);

    world.dispose();
    clock = 100_000;
    await world.streamAround(nearChunk10, 30);
    assert.equal(attempts.get('1_0'), 2, 'disposed world ignores subsequent requests');
  } finally {
    runtime.dispose();
  }
};

const run = async (): Promise<void> => {
  await testWorldStreamBackoff();
  console.log('worldStream chunk backoff tests passed');
};

registerTest(run());
