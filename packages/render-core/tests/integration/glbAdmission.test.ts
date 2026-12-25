import { setImmediate as turn } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { acquireGlbBuffer } from '../../src/glbBuffers';

const [MIB, AE] = [1024 * 1024, { name: 'AbortError' }];
const tick = () => new Promise<void>((r) => setTimeout(r, 20));
const gate = () => {
  let open!: () => void;
  return { wait: new Promise<void>((r) => (open = r)), open };
};
const sr = (c: number[], g: Promise<void>[] = [], h: HeadersInit = {}, oc?: () => void) => {
  let i = 0;
  return new Response(
    new ReadableStream({
      async pull(ctl) {
        if (i >= c.length) return ctl.close();
        if (i < g.length) await g[i];
        ctl.enqueue(new Uint8Array(c[i++]!));
      },
      cancel: () => oc?.(),
    }),
    { headers: h },
  );
};
const nr = (n: number) => async () => new Response(new Uint8Array(n));
const cl = (n: number) => ({ 'content-length': String(n) });
const sc = (k: string, fetchFn: typeof fetch, o = {}) =>
  acquireGlbBuffer(`https://t/${k}`, { fetchFn, ...o });
const bodyless = () =>
  ({
    ok: true,
    headers: new Headers(),
    arrayBuffer: async () => new ArrayBuffer(40 * MIB),
  }) as Response;
const run = async () => {
  const [g0, g1, s0, s1, b40] = [gate(), gate(), gate(), gate(), new Uint8Array(40 * MIB)];
  const [dl, ac, ord, pf] = [[0, 0], new AbortController(), [] as string[], globalThis.fetch];
  let [ev, cx, bf, af, bd, bp, sf, c65] = [0, 0, 0, 0, false, false, 0, false];
  // 1. Exact Evidence case: two 40 MiB scoped fetches, no Content-Length.
  const pEv = [g0, g1].map((g, i) =>
    sc(`e${i}`, async () => sr([40 * MIB], [g.wait])).then((l) => (ev++, l)),
  );
  (g0.open(), await tick(), g1.open(), await tick(), assert.equal(ev, 1));
  ((await pEv[0]!).release(), await tick(), assert.equal(ev, 2), (await pEv[1]!).release());
  // 2. Deadlock freedom: two understated 10 MiB readers hold 25 MiB each, grow to 40 MiB.
  const pDl = [s0, s1].map((s, i) =>
    sc(`d${i}`, async () => {
      const g = ++dl[i] === 1 ? [Promise.resolve(), s.wait] : [];
      return sr([25 * MIB, 15 * MIB], g, cl(10 * MIB), () => cx++);
    }),
  );
  (await tick(), s0.open(), s1.open());
  const w = await Promise.race(pDl.map((p, i) => p.then((l) => ({ i, l }))));
  const pBlk = sc('b', nr(MIB), { signal: ac.signal });
  (assert.equal(cx, 1), ac.abort(), await assert.rejects(pBlk, AE));
  (w.l.release(), (await pDl[1 - w.i]!).release(), assert.deepEqual([...dl].sort(), [1, 2]));
  // 3. Bodyless response, accurate Content-Length (no spin on equal headers) & shared/scoped.
  const h1 = await sc('h', async () => new Response(b40));
  const pB = sc('y', async () => (bf++, bodyless()), {
    onProgress: (p: number) => p === 1 && (bp = true),
  }).then((l) => ((bd = true), l));
  (await tick(), assert.deepEqual([bd, bp], [false, false]), h1.release());
  ((await pB).release(), assert.equal(bf, 2));
  const h2 = await sc('h2', async () => new Response(b40));
  const pA = sc('a', async () => (af++, sr([40 * MIB], [], cl(40 * MIB))));
  (await tick(), assert.equal(af, 1), h2.release(), (await pA).release(), assert.equal(af, 2));
  globalThis.fetch = async () => (sf++, new Response(new Uint8Array(4)));
  try {
    const [a, b, c] = await Promise.all([
      acquireGlbBuffer('https://t/s'),
      acquireGlbBuffer('https://t/s'),
      sc('s', nr(8)),
    ]);
    assert.deepEqual([sf, a.buffer === b.buffer, a.buffer !== c.buffer], [1, true, true]);
    [a, b, c].forEach((l) => l.release());
  } finally {
    globalThis.fetch = pf;
  }
  // 4. Lone oversized head (no starvation) & 64-entry count pressure.
  const pin = await sc('p', nr(MIB));
  const pO = sc('o', async () => sr([65 * MIB], [], cl(65 * MIB))).then(
    (l) => (ord.push('o'), l.release(), l.buffer.byteLength),
  );
  const pS = sc('q', nr(MIB)).then((l) => (ord.push('s'), l.release()));
  (await tick(), assert.deepEqual(ord, []), pin.release());
  (assert.equal(await pO, 65 * MIB), await pS, assert.deepEqual(ord, ['o', 's']));
  const h64 = await Promise.all(Array.from({ length: 64 }, (_, i) => sc(`c${i}`, nr(1))));
  const p65 = sc('c65', nr(1)).then((l) => ((c65 = true), l));
  (await tick(), assert.equal(c65, false), h64[0]!.release(), (await p65).release());
  h64.slice(1).forEach((l) => l.release());
  // 5. Decoded overrun under capacity keeps concurrent known-size admission open.
  const cg = gate();
  let c2 = false;
  const pC1 = sc('gz1', async () => sr([200, 200], [Promise.resolve(), cg.wait], cl(100)));
  await tick();
  const pC2 = sc('gz2', async () => sr([1], [], cl(1))).then((l) => ((c2 = true), l));
  (await tick(), assert.equal(c2, true), cg.open(), (await pC1).release(), (await pC2).release());
  // 6. Waiter progress failures, cache hit, final-waiter cancel, abort & re-entrancy.
  const [boom, isBoom, gJ, gS, gF] = [
    new Error('boom'),
    (e: unknown) => e === boom,
    gate(),
    gate(),
    gate(),
  ];
  const [fc, cc]: [Record<string, number>, Record<string, number>] = [{}, {}];
  const [acW, acQ, saved, re] = [
    new AbortController(),
    new AbortController(),
    globalThis.fetch,
    [] as Promise<{ release: () => void }>[],
  ];
  const aq = (k: string, o = {}) => acquireGlbBuffer(`https://t/${k}`, o);
  const on = (at: number, fn?: () => void) => (p: number) => {
    if (p !== at) return;
    fn?.();
    throw boom;
  };
  globalThis.fetch = async (u, init) => {
    const k = String(u).slice(10);
    fc[k] = (fc[k] ?? 0) + 1;
    const onC = () => (cc[k] = (cc[k] ?? 0) + 1);
    if (k === 'j') return (await gJ.wait, sr([64 * MIB], [], cl(64 * MIB), onC));
    if (k === 'error' || (k.startsWith('pending') && fc[k] === 1)) {
      const cancel = () => {
        onC();
        throw boom;
      };
      return k === 'error'
        ? new Response(new ReadableStream({ cancel }), { status: 503 })
        : sr([1, 1], [Promise.resolve(), gF.wait], {}, cancel);
    }
    if (k === 'e') return sr([64 * MIB], [], cl(64 * MIB), onC);
    if (k === 's') return sr([1, 1], [gS.wait, gS.wait], cl(2), onC);
    if (k === 'f') {
      init?.signal?.addEventListener('abort', onC, { once: true });
      return sr([1, 1], [Promise.resolve(), gF.wait], cl(2), onC);
    }
    return sr([1], [], cl(1), onC);
  };
  const tm = setTimeout(() => acQ.abort(), 150);
  try {
    const pJ1 = aq('j');
    await assert.rejects(aq('j', { onProgress: on(0.25) }), isBoom);
    const pQ1 = aq('q', { signal: acQ.signal });
    await assert.rejects(aq('q', { onProgress: on(0.25) }), isBoom);
    gJ.open();
    const lJ = await pJ1;
    (lJ.release(), (await pQ1).release(), clearTimeout(tm));
    const lB = await aq('b');
    assert.deepEqual([lJ.buffer.byteLength, fc.j, fc.q, fc.b], [64 * MIB, 1, 1, 1]);
    await assert.rejects(
      aq('q', { onProgress: on(1, () => (lB.release(), (re[0] = aq('r')))) }),
      isBoom,
    );
    ((await re[0]!).release(), assert.deepEqual([fc.q, fc.r], [1, 1]));
    const pS0 = aq('s');
    const cS = Promise.all([
      assert.rejects(aq('s', { onProgress: on(0.5) }), isBoom),
      assert.rejects(aq('s', { onProgress: on(1) }), isBoom),
      assert.rejects(
        aq('s', { signal: acW.signal, onProgress: (p: number) => p === 0.5 && acW.abort() }),
        AE,
      ),
    ]);
    const lS0 = (gS.open(), await cS, await pS0);
    (assert.deepEqual([lS0.buffer.byteLength, fc.s, cc.s ?? 0], [2, 1, 0]), lS0.release());
    // Unknown length blocks admission until the final waiter leaves, without EOF.
    for (const shared of [false, true]) {
      const [reading, first, last] = [gate(), new AbortController(), new AbortController()];
      const [key, nextKey] = ['pending' + shared, 'next' + shared];
      const fetchFn = shared ? undefined : globalThis.fetch;
      const one = aq(key, { fetchFn, signal: first.signal, onProgress: reading.open });
      await reading.wait;
      const peer = shared && aq(key, { signal: last.signal });
      const next = aq(nextKey);
      assert.equal(fc[nextKey], undefined);
      first.abort();
      await assert.rejects(one, AE);
      if (peer) {
        assert.deepEqual([fc[nextKey], cc[key]], [undefined, undefined]);
        last.abort();
        await assert.rejects(peer, AE);
      }
      await turn();
      assert.deepEqual([cc[key], fc[nextKey]], [1, 1]);
      (await next).release();
      (await aq(key, { fetchFn })).release();
      assert.equal(fc[key], 2);
    }
    await assert.rejects(aq('f', { onProgress: on(0.5) }), isBoom);
    assert.ok(fc.f === 1 && (cc.f ?? 0) >= 1);
    await assert.rejects(aq('e', { onProgress: on(1, () => (re[1] = aq('e2'))) }), isBoom);
    ((await re[1]!).release(), assert.deepEqual([fc.e, fc.e2], [1, 1]));
    for (let i = 1; i <= 3; i++) {
      await assert.rejects(aq('error'), /503/);
      assert.equal(cc.error, i);
    }
    const stop = new AbortController();
    let joined!: ReturnType<typeof aq>;
    const original = aq('finish');
    await Promise.all([
      assert.rejects(aq('finish', { onProgress: on(1, () => (joined = aq('finish'))) }), isBoom),
      assert.rejects(
        aq('finish', { signal: stop.signal, onProgress: (p: number) => p === 1 && stop.abort() }),
        AE,
      ),
    ]);
    const [a, b] = await Promise.all([original, joined]);
    assert.deepEqual([fc.finish, a.buffer === b.buffer], [1, true]);
    a.release();
    const full = aq('j');
    await turn();
    assert.equal(cc.j, 1);
    b.release();
    await turn();
    assert.equal(fc.j, 3);
    (await full).release();
  } finally {
    (clearTimeout(tm), (globalThis.fetch = saved));
  }
  // A covered declaration unblocks FIFO both initially and after unknown-size deferral.
  for (const retry of [false, true]) {
    const [deferred, reading, end] = [gate(), gate(), gate()];
    const held = retry && (await sc('held', nr(b40.length)));
    let starts = 0;
    const pending = sc(
      'covered',
      async () => {
        if (++starts === 1 && retry)
          return sr([b40.length, 1], [Promise.resolve(), end.wait], {}, deferred.open);
        return sr([1, 0], [Promise.resolve(), end.wait], cl(1));
      },
      { onProgress: reading.open },
    );
    if (held) {
      await deferred.wait;
      held.release();
    }
    await reading.wait;
    const next = sc('next', async () => (++starts, sr([1])));
    assert.equal(starts, retry ? 3 : 2);
    (await next).release();
    end.open();
    (await pending).release();
  }
  // 7. Unbound fetch receiver (no request-record `this`), abort forwarding & scoped control.
  const seen: string[] = [];
  const [acR, rxB] = [new AbortController(), new Uint8Array([103, 108, 84, 70])];
  let aborted = false;
  const rxFn: typeof fetch = async function (this: unknown, u, init) {
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    assert.ok(init?.signal instanceof AbortSignal);
    seen.push(String(u));
    if (String(u) !== 'https://t/rxa') return new Response(rxB);
    return new Promise((_, r) => {
      const done = () => ((aborted = true), r(new DOMException('', 'AbortError')));
      init.signal!.addEventListener('abort', done, { once: true });
    });
  };
  globalThis.fetch = rxFn;
  try {
    const [lD, lC] = await Promise.all([aq('rx'), sc('rx', rxFn)]);
    const pA = aq('rxa', { signal: acR.signal });
    (await tick(), acR.abort(), await assert.rejects(pA, AE));
    const got = [new Uint8Array(lD.buffer), new Uint8Array(lC.buffer), seen, aborted];
    assert.deepEqual(got, [rxB, rxB, ['https://t/rx', 'https://t/rx', 'https://t/rxa'], true]);
    (assert.notEqual(lD.buffer, lC.buffer), lD.release(), lC.release());
  } finally {
    globalThis.fetch = pf;
  }
};
void run().catch((e) => ((process.exitCode = 1), Promise.reject(e)));
