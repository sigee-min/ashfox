import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildWorldDeliveryArtifacts,
  verifyBundle,
  WORLD_DELIVERY_FILE,
} from '@ashfox/asset-build';
import {
  openWorldDelivery,
  validateWorldDelivery,
  worldDeliveryPhysicalPaths,
} from '../../../library/sdk/three/adapters/v185';
import { MULTI_CHUNK_WORLD } from '../../../../packages/engine-core/tests/support/parallelVale';
import { livestockEntries } from '../../../../packages/engine-core/tests/support/livestock';
import { assertBundleParity } from './support/bundleparity';

const VECTOR_GEN = '349b1b8c9cd351a4957a11f12782f7df575f7d4ac820976671aa07cd2b79169a';
const run = async () => {
  const names = livestockEntries.map(({ name }) => name);
  const arts = await assertBundleParity('parallel_vale', MULTI_CHUNK_WORLD, names);
  assert.equal(arts.filter((a) => /c_\d+_\d+\.glb$/.test(a.path)).length, 16);
  const pfx = 'assets/parallel_vale/';
  const dlvArt = arts.find((a) => a.path === `${pfx}${WORLD_DELIVERY_FILE}`)!;
  const dlv = validateWorldDelivery(JSON.parse(Buffer.from(dlvArt.bytes).toString('utf8')));
  const phys = arts
    .filter((a) => a.path.startsWith(pfx) && a.path !== dlvArt.path)
    .map((a) => a.path.slice(pfx.length))
    .sort();
  assert.deepEqual(worldDeliveryPhysicalPaths(dlv), phys);
  assert.ok(dlv.files.some((f) => (f.parts?.length ?? 0) >= 2));

  const payload = Buffer.alloc(40, 0x2a);
  const built = buildWorldDeliveryArtifacts('w', [{ path: 'a.bin', bytes: payload }], {
    maxPartBytes: 16,
  });
  assert.equal(built.manifest.generation, VECTOR_GEN); // Shared vector with Bevy delivery.rs.
  const files = new Map(built.files.map((f) => [f.path, f.bytes]));
  const base = 'https://cdn-relocated.example/w/';
  let calls = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const fetchFn: typeof fetch = async (input) => {
    calls += 1;
    const rel = new URL(String(input), base).pathname.slice(3);
    if (rel === 'a.bin.part-000.bin') await gate;
    const bytes = files.get(rel);
    return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
  };
  const url = `${base}${WORLD_DELIVERY_FILE}`;
  const h1 = await openWorldDelivery(url, { fetchFn, maxRetainedBytes: 50 });
  const h2 = await openWorldDelivery(url, { fetchFn, maxRetainedBytes: 50 });
  const ac = new AbortController();
  const pAbort = h1.acquireBlobUrl('a.bin', { signal: ac.signal });
  const pKeep = h2.acquireBlobUrl('a.bin');
  ac.abort();
  await assert.rejects(pAbort, { name: 'AbortError' });
  open();
  const lease = await pKeep;
  assert.equal(Buffer.from(await h2.readEntryBytes('a.bin')).compare(payload), 0);
  const hp = await openWorldDelivery(url, { fetchFn, maxRetainedBytes: 10 });
  await assert.rejects(hp.acquireBlobUrl('a.bin'), /budget/i);
  lease.release();
  const st = h2.stats();
  assert.ok(calls > 0 && st.activeLeases === 0 && st.activeBlobs === 0 && st.revokedUrls >= 1);
  (await h2.acquireBlobUrl('a.bin')).release(); // Durable reload after final release.
  [h1, h2, hp].forEach((h) => h.dispose());
  await assert.rejects(openWorldDelivery(url, { fetchFn, expectedGeneration: '0'.repeat(64) }));
  const raw = JSON.stringify(built.manifest);
  for (const [f, t] of [
    ['"a.bin"', '"../x.bin"'],
    ['"offset":16', '"offset":12'],
    ['"offset":16', '"offset":20'],
  ])
    assert.throws(() => validateWorldDelivery(JSON.parse(raw.replace(f!, t!))));
  const bad = raw.replace(built.manifest.files[0]!.parts![0]!.sha256, '0'.repeat(64));
  await assert.rejects(openWorldDelivery(url, { fetchFn: async () => new Response(bad) }));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-dlv-'));
  try {
    assert.throws(() => verifyBundle(tmp, '0'.repeat(64)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
