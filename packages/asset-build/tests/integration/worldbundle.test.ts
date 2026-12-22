import { ok, equal as eq, deepEqual as dq, rejects as rj, throws } from 'node:assert/strict';
import os from 'node:os';
import * as a from '@ashfox/asset-build';
import * as dlv from '../../../library/sdk/three/adapters/v185';
import { MULTI_CHUNK_WORLD } from '../../../../packages/engine-core/tests/support/parallelVale';
import { livestockEntries } from '../../../../packages/engine-core/tests/support/livestock';
import { assertBundleParity } from './support/bundleparity';
const GP = '40b303eba8c8b7884c4bb368238cfe7a4eb0fb13bf92ba1f6a8e2ed16993f53f';
const GH = '633196f2d08ec7181da268f1f12240e91f036208c1642b884993caf12ccdcc7b';
const run = async () => {
  const [nm, z, d] = [livestockEntries.map((x) => x.name), '0'.repeat(64), Buffer.alloc(40, 42)];
  const [arts, bn] = [await assertBundleParity('parallel_vale', MULTI_CHUNK_WORLD, nm), 'a.bin'];
  const [pfx, dp, ps] = ['assets/parallel_vale/', 'delivery.json', arts.map((x) => x.path)];
  const val = (s: string, o?: object) => dlv.validateWorldDelivery(JSON.parse(s), o);
  const m = val(Buffer.from(arts.find((x) => x.path === pfx + dp)!.bytes).toString());
  const rel = ps.filter((p) => p.startsWith(pfx) && p !== pfx + dp).map((p) => p.slice(pfx.length));
  ok(ps.filter((p) => /c_\d+_\d+\.glb$/.test(p)).length === 16 && m.layout === 'portable');
  ok(!rel.some((p) => p.includes('.part-')) && dp === a.WORLD_DELIVERY_FILE);
  dq(dlv.worldDeliveryPhysicalPaths(m), rel.sort());
  const mk = (layout: a.WorldDeliveryLayout) =>
    a.buildWorldDeliveryArtifacts('w', [{ path: 'a.bin', bytes: d }], { layout, maxPartBytes: 16 });
  const [bP, bH] = [mk('portable'), mk('hosted')];
  ok(bP.manifest.generation === GP && bH.manifest.generation === GH && bP.files.length === 2);
  ok(bP.manifest.files[0]!.sha256 === bH.manifest.files[0]!.sha256 && bH.files.length === 4);
  const [fm, base] = [new Map(bH.files.map((f) => [f.path, f.bytes])), 'https://cdn.example/w/'];
  let [calls, fail0, onP0, open] = [0, false, (): unknown => 0, () => {}];
  const fetchFn: typeof fetch = async (u) => {
    const k = (calls++, new URL(String(u), base).pathname.slice(3));
    if (k.endsWith('0.bin') && (await onP0(), fail0)) return new Response(null, { status: 500 });
    const b = fm.get(k);
    return new Response(b ? new Uint8Array(b) : null, { status: b ? 200 : 404 });
  };
  const gate = () => new Promise<void>((r) => (open = r));
  onP0 = gate;
  const op = (o: object) => dlv.openWorldDelivery(base + dp, { fetchFn, ...o });
  const [h1, h2, hp] = await Promise.all([50, 50, 10].map((n) => op({ maxRetainedBytes: n })));
  const [ac, C] = [new AbortController(), AbortController];
  const [pA, pK] = [h1!.acquireBlobUrl(bn, { signal: ac.signal }), h2!.acquireBlobUrl(bn)];
  await (ac.abort(), rj(pA, { name: 'AbortError' }));
  const lease = (open(), (onP0 = () => 0), await pK);
  eq(Buffer.from(await h2!.readEntryBytes('a.bin')).compare(d), 0);
  await rj(hp!.acquireBlobUrl('a.bin'), /budget/i);
  const st = (lease.release(), h2!.stats());
  ok(calls > 0 && !st.activeLeases && !st.activeBlobs && st.revokedUrls >= 1 && !st.stagingBytes);
  ((await h2!.acquireBlobUrl('a.bin')).release(), [h1!, h2!, hp!].forEach((h) => h.dispose()));
  for (const ab of [false, true]) {
    let [n, a1, a2] = [0, new C(), new C()];
    fail0 = !ab;
    onP0 = () => (++n === 2 ? (ab && a1.abort(), open(), a2.abort()) : gate());
    const hx = await op({ maxConcurrency: 2, maxStagingBytes: 40 });
    const q = (c: AbortController) => hx.readEntryBytes('a.bin', { signal: c.signal });
    await Promise.all([rj(q(a1), ab ? { name: 'AbortError' } : /500/), q(a2).catch(() => {})]);
    await new Promise((r) => setImmediate(r));
    eq((hx.dispose(), hx.stats().stagingBytes), 0);
  }
  const [raw, rawP] = [JSON.stringify(bH.manifest), JSON.stringify(bP.manifest)];
  const bf = async () => new Response(raw.replace(bH.manifest.files[0]!.parts![0]!.sha256, z));
  for (const o of [{ expectedGeneration: z }, { expectedLayout: 'portable' }, { fetchFn: bf }])
    await rj(op(o));
  const bad = ['a.bin"|../x.bin"', 'set":16|set":12', 'set":16|set":20', 'hosted"|portable"'];
  for (const [f, t] of bad.map((s) => s.split('|'))) throws(() => val(raw.replace(f!, t!)));
  throws(() => val(rawP.replace('portable"', 'hosted"'), { maxPartBytes: 16 }));
  throws(() => a.verifyBundle(os.tmpdir(), z));
};
run().catch((e) => (console.error(e), (process.exitCode = 1)));
