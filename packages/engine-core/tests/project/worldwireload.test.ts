import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createAshfoxRuntime } from '../../../../library/sdk/three/v185/runtime';
import { loadWorldFromManifestUrl } from '../../../render-core/src/worldLoader';

// #300 A4: the Three.js SDK and render-core world loaders validate the canonical wire schema
// before fetching any horizon, chunk or height bin, and reject corrupt `.height.bin` sidecars.
const VALID = {
  schemaVersion: 2,
  id: 'wire_world',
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
    { cx: 0, cz: 0, boundsMin: [-64, 0, -64], boundsMax: [0, 16, 0], heightMin: 0, heightMax: 16 },
  ],
};

type Doc = Record<string, unknown>;
const INVALID: readonly (readonly [string, Doc, RegExp])[] = [
  ['wrong version', { ...VALID, schemaVersion: 1 }, /schemaVersion/],
  ['implicit grid', { ...VALID, chunksPerAxis: undefined }, /chunksPerAxis/],
  ['missing heightBin', { ...VALID, heightBin: undefined }, /heightBin/],
  ['duplicate chunk', { ...VALID, chunks: [...VALID.chunks, ...VALID.chunks] }, /duplicates/],
];

/** `JSON.stringify` drops `undefined`, turning the overrides above into missing fields. */
const wire = (doc: Doc): Doc => JSON.parse(JSON.stringify(doc)) as Doc;

const withFetch = async (
  respond: (url: string) => Response,
  run: () => Promise<void>,
): Promise<void> => {
  const prev = globalThis.fetch;
  globalThis.fetch = async (url) => respond(String(url));
  try {
    await run();
  } finally {
    globalThis.fetch = prev;
  }
};

const testThreeSdkRejects = async (): Promise<void> => {
  let loads = 0;
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: { assets: [] },
    loader: {
      loadAsync: async (url: string) => {
        loads += 1;
        throw new Error(`unexpected template load ${url}`);
      },
    },
  });
  try {
    for (const [label, doc, pattern] of INVALID) {
      await assert.rejects(
        runtime.loadWorld('wire_world', { manifest: wire(doc) as never, streamSidecars: false }),
        pattern,
        label,
      );
    }
    assert.equal(loads, 0, 'no horizon or chunk template is acquired for a rejected manifest');
  } finally {
    runtime.dispose();
  }
};

const testRenderCoreRejects = async (): Promise<void> => {
  let glbLoads = 0;
  const loadGlb = async () => {
    glbLoads += 1;
    return { scene: new THREE.Group() };
  };
  for (const [label, doc, pattern] of INVALID) {
    let binFetches = 0;
    await withFetch(
      (url) => {
        if (url.endsWith('.height.bin')) binFetches += 1;
        return new Response(JSON.stringify(wire(doc)));
      },
      async () => {
        await assert.rejects(
          loadWorldFromManifestUrl('https://example.test/w.world.json', { loadGlb }),
          pattern,
          label,
        );
      },
    );
    assert.equal(binFetches, 0, `${label}: no height bin is fetched`);
  }
  assert.equal(glbLoads, 0, 'no GLB is loaded for a rejected manifest');
};

const testRenderCoreDecodesHeightBins = async (): Promise<void> => {
  const respond = (bin: Uint8Array<ArrayBuffer>) => (url: string) =>
    url.endsWith('.height.bin') ? new Response(bin) : new Response(JSON.stringify(VALID));
  const opts = { loadGlb: async () => ({ scene: new THREE.Group() }) };
  // Four little-endian u16 samples: 0, 65535, 0x0100 (256) and 0x0001 (1).
  const bin = new Uint8Array([0x00, 0x00, 0xff, 0xff, 0x00, 0x01, 0x01, 0x00]);
  await withFetch(respond(bin), async () => {
    const loaded = await loadWorldFromManifestUrl('https://example.test/w.world.json', opts);
    const field = loaded.heightBins.get('0_0');
    assert.ok(field?.heights instanceof Float32Array, 'height bins decode to metres');
    assert.deepEqual(
      Array.from(field.heights),
      [0, 16, (256 / 65535) * 16, (1 / 65535) * 16].map(Math.fround),
    );
    assert.equal(field.spacing, 32);
  });
  await withFetch(respond(new Uint8Array(6)), async () => {
    await assert.rejects(
      loadWorldFromManifestUrl('https://example.test/w.world.json', opts),
      /height bin holds 6 bytes, expected 8/,
      'a truncated height bin fails the load',
    );
  });
};

const run = async (): Promise<void> => {
  await testThreeSdkRejects();
  await testRenderCoreRejects();
  await testRenderCoreDecodesHeightBins();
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
