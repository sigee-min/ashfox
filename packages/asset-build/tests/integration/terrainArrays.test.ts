import { deepEqual as dq, throws } from 'node:assert/strict';
import * as a from '@ashfox/asset-build';
import * as w from '@ashfox/engine-core/exports/world';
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
