import { deepEqual as dq, ok, rejects, throws } from 'node:assert/strict';
import * as THREE from 'three';
import * as a from '@ashfox/asset-build';
import * as w from '@ashfox/engine-core/exports/world';
import * as sdk from '../../../library/sdk/three/adapters/v185';
const b =
  'q0tUWCAyMLsNChoKAAAAAAAAAAAEAAAABAAAAAAAAAADAAAAAQAAAAMAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACYAAAAAAAAAAgAAAAAAAAAAAAAAAAAAACgAAAAAAAAAAgAAAAAAAAAAAAAAAAAAACoAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=|Z2xURgIAAAB4AQAAVAEAAEpTT057ImFzc2V0Ijp7InZlcnNpb24iOiIyLjAifSwibWVzaGVzIjpbeyJwcmltaXRpdmVzIjpbeyJhdHRyaWJ1dGVzIjp7IlRFWENPT1JEXzAiOjB9LCJtYXRlcmlhbCI6MH1dfV0sIm1hdGVyaWFscyI6W3sibmFtZSI6IndvcmxkX3NjYXR0ZXIiLCJleHRyYXMiOnsiYXNoZm94VGVycmFpbkFycmF5Ijp7ImNvbHMiOjIsInJvd3MiOjIsInRpbGVQeCI6NCwic2NhdHRlciI6dHJ1ZX19fV0sImFjY2Vzc29ycyI6W3siYnVmZmVyVmlldyI6MCwiY29tcG9uZW50VHlwZSI6NTEyNiwiY291bnQiOjEsInR5cGUiOiJWRUMyIn1dLCJidWZmZXJWaWV3cyI6W3siYnVmZmVyIjowLCJieXRlTGVuZ3RoIjo4fV19ICAgCAAAAEJJTgAAAEA/AABAPw==';
const [k, g] = b.split('|').map((s) => Buffer.from(s, 'base64'));
const [sourceSha256, { parse }, o] = ['a'.repeat(64), JSON, { layout: 'hosted' as const }];
const ix = w.buildTerrainLayerIndex(4, 2, 4, [6, 1, 6, 3], ['terrain']);
const sl = a.TERRAIN_ARRAY_SLOT_SPECS.map((spec) => ({ spec, sourceSha256, bytes: k! }));
const f = a.finalizeTerrainArrayArtifacts(ix, sl);
const [db, t] = [f.artifacts.at(-1)!.bytes, a.validateTerrainArraysDescriptor];
const p = t(parse(Buffer.from(db).toString()), { expectedGeneration: f.descriptor.generation });
const { buildWorldDeliveryArtifacts: dl, WORLD_PART_MAX_BYTES: M } = a;
const ps = (n: number) => dl('w', [{ path: 'b.ktx2', bytes: new Uint8Array(n) }], o).manifest;
const [r, m] = [w.proveLayerRemapTotality, new Map([[a.WORLD_TERRAIN_ARRAYS_FILE, db]])];
for (const [got, exp] of [
  [ix.sourceLayers, [1, 3, 6]],
  [r(ix, [1, 3, 6]).ok, true],
  [r(ix, [1, 5]).ok, false],
  [w.buildTerrainMipChain(new Uint8Array(64).fill(255), 4, 4, 'srgb')[2]!.data[3], 255],
  [a.terrainArraysCoveragePaths(m).length, 4],
  [ps(M).files[0]!.parts?.length, undefined],
  [ps(M + 1).files[0]!.parts?.length, 2],
  [w.extractReachableWorldLayerIndex([['chunks/c_0_0.glb', g!]])!.sourceLayers, [3]],
])
  dq(got, exp);
throws(() => a.validateKtx2Header(k!.subarray(0, 40), { tilePx: 4, layerCount: 3, mipLevels: 3 }));
throws(() => t(p, { expectedGeneration: '0'.repeat(64) }));
throws(() => t({ ...p, encoder: 'ktx2-encoder@0.5.0' }));

const checkDelivery = async () => {
  const srcPath = f.descriptor.slots[0]!.sourcePath;
  const [dlvUrl, zero] = ['https://e/w/delivery.json', '0'.repeat(64)];
  const files = f.descriptor.slots.flatMap((s) => [
    { path: s.path, size: s.size, sha256: s.sha256, mediaType: 'application/octet-stream' },
    { path: s.sourcePath, size: 4, sha256: s.sourceSha256, mediaType: 'image/png' },
  ]);
  const base = dl('w', [...f.artifacts, { path: 'h.glb', bytes: g! }], { layout: 'portable' });
  const map = new Map(base.files.map((x) => [x.path, x.bytes]));
  const fetchDlv: typeof fetch = async (req) => {
    const body = map.get(new URL(String(req)).pathname.slice(3));
    return new Response(body ? new Uint8Array(body) : null, { status: body ? 200 : 404 });
  };
  const skips: unknown[] = [];
  let [hold, loads, rel] = [false, 0, () => {}];
  const loadGlbImpl = async (_u: string, info: Record<string, unknown>) => {
    skips.push(info.skipTextureUrls);
    if (hold && ++loads)
      await new Promise<void>((r, j) => {
        rel = r;
        const onA = () => j(new DOMException('Aborted', 'AbortError'));
        (info.signal as AbortSignal)?.addEventListener('abort', onA, { once: true });
      });
    return { scene: new THREE.Group(), animations: [] };
  };
  const dlv = await sdk.openWorldDelivery(dlvUrl, { fetchFn: fetchDlv, loadGlbImpl });
  const verify = sdk.loadVerifiedTerrainArraysDescriptor;
  const invDlv = (bad: typeof files) => ({ ...dlv, inventory: { ...dlv.inventory, files: bad } });
  const readBytes = async (r: string) =>
    r === a.WORLD_TERRAIN_ARRAYS_FILE ? db : new Uint8Array();
  for (const [suf, patch] of [
    ['base.ktx2', { size: 1 }],
    ['base.ktx2', { sha256: zero }],
    [srcPath, { sha256: zero }],
  ] as const) {
    const bad = files.map((x) => (x.path.endsWith(suf) ? { ...x, ...patch } : x));
    await rejects(verify({ ...invDlv(bad), readEntryBytes: readBytes }), /mismatch|missing/i);
  }
  const [orig, tex] = [sdk.getTerrainArraysLoader(), new THREE.DataArrayTexture()];
  sdk.bindTerrainArraysLoader(async (arg) => ({
    descriptor: (await verify(arg.delivery as sdk.WorldDeliveryHandle, arg.signal)).descriptor,
    textures: { base: tex, mr: tex, normal: tex },
    dispose: () => {},
  }));
  const mf = parse(
    '{"schemaVersion":1,"id":"w","size":16,"chunkSize":16,"chunksPerAxis":1,"seaLevel":0,"heightMin":0,"heightMax":4,"heightBin":{"layout":"column_top_u16","samplesPerAxis":1,"spacing":16,"decodeMin":0,"decodeMax":4},"horizonFile":"h.glb","chunks":[{"cx":0,"cz":0,"boundsMin":[0,0,0],"boundsMax":[16,4,16],"heightMin":0,"heightMax":4}]}',
  );
  const fullDlv = invDlv([...dlv.inventory.files, ...files.filter((x) => x.path.endsWith('.png'))]);
  const newRt = (renderer?: THREE.WebGLRenderer) =>
    sdk.createAshfoxRuntime({ scene: new THREE.Scene(), renderer });
  const open = (rt: ReturnType<typeof newRt>, signal?: AbortSignal) =>
    rt.loadWorld(dlvUrl, { manifest: mf, delivery: fullDlv, enableAtmosphere: false, signal });
  const worlds = await Promise.all([open(newRt({} as THREE.WebGLRenderer)), open(newRt())]);
  const skipUrl = new URL(srcPath, dlv.baseDirUrl).href;
  ok(skips.some((s) => Array.isArray(s) && s.includes(skipUrl)) && skips.some((s) => !s));
  hold = true;
  const [ac, rt] = [new AbortController(), newRt()];
  const [pA, pB] = [open(rt, ac.signal), open(rt)];
  while (!loads) await new Promise((r) => setImmediate(r));
  ac.abort();
  rel();
  await rejects(pA, { name: 'AbortError' });
  [...worlds, await pB, dlv].forEach((h) => h.dispose());
  dq(loads, 1);
  if (orig) sdk.bindTerrainArraysLoader(orig);
  await checkOwnership(invDlv(files));
};
const checkOwnership = async (world: sdk.WorldDeliveryHandle) => {
  let [starts, reports, hold, open] = [0, 0, Promise.resolve(), () => {}];
  Object.assign(globalThis, {
    fetch: async () => new Response('x'),
    reportError: () => (reports += 1),
    Worker: class extends EventTarget {
      terminate = () => {};
      postMessage = ({ id, basisFormat }: Record<string, number>) => {
        const data = { id, ok: true, levels: [{ data: new Uint8Array(basisFormat! * 16) }] };
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
      };
    },
  });
  const device = (extension: string) => {
    const [live, map, state] = [new Set(), new Map(), { lost: false, budget: 1e5 }];
    const calls: Record<string, unknown> = {
      createTexture: () => (state.budget-- > 0 ? [...live.add({})].at(-1) : null),
      deleteTexture: (handle: object) => live.delete(handle),
      isTexture: (handle: object) => live.has(handle),
      isContextLost: () => state.lost,
      getExtension: (name: string) => name === extension,
    };
    const gl = new Proxy(calls, { get: (known, key: string) => known[key] ?? (() => null) });
    const get = (key: object) => map.get(key) ?? map.set(key, {}).get(key);
    const fake = { domElement: new EventTarget(), getContext: () => gl, properties: { get } };
    // three resets its texture records before SDK restore listeners run
    const lost = () => (live.clear(), map.clear(), new Event('webglcontextrestored'));
    const restore = () => fake.domElement.dispatchEvent(lost());
    return { live, state, restore, rt: Object.assign({} as THREE.WebGLRenderer, fake) };
  };
  const [A, B] = [device('EXT_texture_compression_bptc'), device('WEBGL_compressed_texture_etc')];
  const arrays = await sdk.loadWorldTerrainArrays({
    renderer: A.rt,
    delivery: {
      ...world,
      readEntryBytes: (path: string) => hold.then(() => (path.endsWith('.json') ? db : k!)),
    },
    transcoderJsUrl: 't.js',
    transcoderWasmUrl: 't.wasm',
    onProgress: (fraction) => void (starts += Number(fraction === 0.05)),
  });
  const until = async (done: () => boolean) => {
    for (let i = 0; !done(); i += 1, await new Promise((r) => setImmediate(r))) ok(i < 1e5);
  };
  const toB = (during?: (abort: AbortController) => unknown) => {
    const abort = new AbortController();
    hold = new Promise((r) => (open = r));
    const pending = arrays.reload(B.rt, abort.signal);
    during?.(abort);
    open();
    return pending;
  };
  const dispose = () => (arrays.dispose(), arrays.dispose());
  const aborted = () => toB((abort) => (A.restore(), abort.abort()));
  const set = (budget: number, lost = false) => Object.assign(B.state, { budget, lost });
  // Expected [committed target, resident bytes, live on A, live on B, transfers started].
  const onA = (n: number) => ['BC7_RGBA', 288, 3, 0, n];
  const onB = (n: number, live = 3) => ['ETC2_RGBA', 144, 0, live, n];
  for (const [step, expected] of [
    [() => rejects(aborted(), /Abort/).then(() => until(() => A.live.size === 3)), onA(2)],
    [() => Promise.all([rejects(toB(), /Abort/), arrays.reload(A.rt)]), onA(2)],
    [() => (set(1), rejects(toB(), /allocate/)), onA(1)],
    [() => (set(9, true), rejects(toB(), /lost/).then(B.restore)), onA(1)],
    [() => (set(9), toB(A.restore)), onB(2)],
    [async () => A.restore(), onB(0)],
    [() => (B.restore(), until(() => B.live.size === 3)), onB(1)],
    [() => arrays.reload(A.rt), onA(1)], // swaps without a loss: the old owner is released
    [() => (set(9), arrays.reload(B.rt)), onB(1)],
    [() => (dq(reports, 0), set(0), B.restore(), until(() => reports === 1)), onB(1, 0)],
    [() => (set(9), arrays.reload(B.rt)), onB(1)],
    [() => rejects(toB(dispose), /Abort/), onB(1, 0)],
    [() => (B.restore(), rejects(arrays.reload(B.rt), /Abort/)), onB(1, 0)],
  ] as const) {
    starts = 0;
    await step();
    const { residentBytes } = arrays.stats();
    dq([arrays.target.id, residentBytes, A.live.size, B.live.size, starts], expected);
  }
  const { target, workersSpawned, workersTerminated } = arrays.stats();
  dq([target, reports, workersSpawned - workersTerminated], ['ETC2_RGBA', 1, 0]);
};
checkDelivery().catch((err) => (console.error(err), (process.exitCode = 1)));
