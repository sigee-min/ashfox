import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import * as a from '@ashfox/asset-build';
import * as dlv from '../../../library/sdk/three/adapters/v185';
import { MULTI_CHUNK_WORLD } from '../../../../packages/engine-core/tests/support/parallelVale';
import { livestockEntries } from '../../../../packages/engine-core/tests/support/livestock';
import { assertBundleParity } from './support/bundleparity';

const VECTOR_GEN = '349b1b8c9cd351a4957a11f12782f7df575f7d4ac820976671aa07cd2b79169a';
const run = async () => {
  const names = livestockEntries.map(({ name }) => name);
  const arts = await assertBundleParity('parallel_vale', MULTI_CHUNK_WORLD, names);
  const [pfx, z] = ['assets/parallel_vale/', '0'.repeat(64)];
  const dlvPath = `${pfx}${a.WORLD_DELIVERY_FILE}`;
  const paths = arts.map((x) => x.path);
  assert.equal(paths.filter((p) => /c_\d+_\d+\.glb$/.test(p)).length, 16);
  const parse = (s: string) => dlv.validateWorldDelivery(JSON.parse(s));
  const m = parse(Buffer.from(arts.find((x) => x.path === dlvPath)!.bytes).toString());
  const phys = paths.filter((p) => p.startsWith(pfx) && p !== dlvPath);
  assert.deepEqual(dlv.worldDeliveryPhysicalPaths(m), phys.map((p) => p.slice(pfx.length)).sort());
  assert.ok(m.files.some((f) => (f.parts?.length ?? 0) >= 2));

  const d = Buffer.alloc(40, 0x2a);
  const b = a.buildWorldDeliveryArtifacts('w', [{ path: 'a.bin', bytes: d }], { maxPartBytes: 16 });
  assert.equal(b.manifest.generation, VECTOR_GEN);
  const files = new Map(b.files.map((f) => [f.path, f.bytes]));
  const base = 'https://cdn.example/w/';
  let [calls, open] = [0, () => {}];
  const gate = new Promise<void>((r) => (open = r));
  const fetchFn: typeof fetch = async (input) => {
    calls += 1;
    const rel = new URL(String(input), base).pathname.slice(3);
    if (rel === 'a.bin.part-000.bin') await gate;
    const bytes = files.get(rel);
    return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
  };
  const op = (o: object) => dlv.openWorldDelivery(base + a.WORLD_DELIVERY_FILE, { fetchFn, ...o });
  const [h1, h2, hp] = await Promise.all([50, 50, 10].map((n) => op({ maxRetainedBytes: n })));
  const ac = new AbortController();
  const pAbort = h1!.acquireBlobUrl('a.bin', { signal: ac.signal });
  const pKeep = h2!.acquireBlobUrl('a.bin');
  ac.abort();
  await assert.rejects(pAbort, { name: 'AbortError' });
  open();
  const lease = await pKeep;
  assert.equal(Buffer.from(await h2!.readEntryBytes('a.bin')).compare(d), 0);
  await assert.rejects(hp!.acquireBlobUrl('a.bin'), /budget/i);
  lease.release();
  const st = h2!.stats();
  assert.ok(calls > 0 && st.activeLeases === 0 && st.activeBlobs === 0 && st.revokedUrls >= 1);
  (await h2!.acquireBlobUrl('a.bin')).release();
  [h1!, h2!, hp!].forEach((h) => h.dispose());
  await assert.rejects(op({ expectedGeneration: z }));
  const raw = JSON.stringify(b.manifest);
  const s0 = b.manifest.files[0]!.parts![0]!.sha256;
  await assert.rejects(op({ fetchFn: async () => new Response(raw.replace(s0, z)) }));
  const bad = ['a.bin"|../x.bin"', 'set":16|set":12', 'set":16|set":20'];
  for (const [f, t] of bad.map((s) => s.split('|')))
    assert.throws(() => parse(raw.replace(f!, t!)));
  const tmp = fs.mkdtempSync(`${os.tmpdir()}/ashfox-dlv-`);
  try {
    assert.throws(() => a.verifyBundle(tmp, z));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
run().catch((e) => (console.error(e), (process.exitCode = 1)));
