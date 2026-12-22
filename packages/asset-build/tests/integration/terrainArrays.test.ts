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
  [w.buildTerrainMipChain(new Uint8Array(64).fill(255), 4, 'srgb')[2]!.data[3], 255],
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
};
checkDelivery().catch((err) => (console.error(err), (process.exitCode = 1)));
