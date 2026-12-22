import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import { readGameAssetsManifest, readSpriteAtlas } from '../../src/sdk/gameManifest';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { VALID, manifestCases, type ManifestCase } from '../support/gamecases';
import { compiledManifests } from '../support/compiledwire';
import { registerTest } from '../support/pending';
import { nativeTools, checkNativeWetBinding, worldDataFixture } from '../support/nativewire/native';
import { wetFixture } from '../support/nativewire/wetfixture';
import { GAME_WIRE_LIMITS } from '../../../../packages/library/sdk/spec/gameManifest';
import {
  queryChunkOccluderTop,
  queryChunkWetExposure,
  type WetShelterChunk,
} from '../../../../packages/library/sdk/spec/wetness';
import { readAsubSubData } from '../../../../packages/library/sdk/spec/worldWire';
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import {
  createEmptyElevationGrid,
  resolveCameraWaterSample,
  stampWaterTriCells,
} from '../../../../packages/library/sdk/three/core/worldWaterMath';
import {
  decodeAshfoxSubSpans,
  queryChunkWalkableAt,
  sampleSubVerticalSpanAt,
} from '../../../../packages/library/sdk/three/core/worldSubQuery';
import type {
  AshfoxWorldChunkHandle,
  AshfoxWorldManifest,
} from '../../../../packages/library/sdk/three/core/worldTypes';

type Doc = Record<string, unknown>;
const MANIFEST_URL = 'https://fixture.invalid/manifest.json';

const ATLAS: Doc = {
  format: 'ashfox-sprite-atlas',
  version: 1,
  uvOrigin: 'top-left',
  image: 'sprites/atlas.png',
  width: 32,
  height: 32,
  padding: 0,
  sprites: {
    'ui.panel': {
      frame: { x: 0, y: 0, w: 16, h: 16 },
      uv: [0, 0, 0.5, 0.5],
      nineSlice: { left: 2, right: 2, top: 2, bottom: 2 },
    },
  },
};
const atlasWith = (patch: Doc): Doc => ({ ...structuredClone(ATLAS), ...patch });
const frameWith = (patch: Doc): Doc => {
  const sprites = structuredClone(ATLAS.sprites) as Record<string, Doc>;
  return atlasWith({ sprites: { 'ui.panel': { ...sprites['ui.panel'], ...patch } } });
};
const BAD_ATLASES: readonly (readonly [string, Doc, RegExp])[] = [
  ['format', atlasWith({ format: 'texture-packer' }), /atlas\.format is not a valid const/],
  ['version', atlasWith({ version: 2 }), /atlas\.version is not a valid const/],
  ['uvOrigin', atlasWith({ uvOrigin: 'bottom-left' }), /atlas\.uvOrigin is not a valid const/],
  ['unknown key', atlasWith({ trim: true }), /atlas has unknown field 'trim'/],
  ['out of bounds', frameWith({ frame: { x: 20, y: 0, w: 16, h: 16 } }), /outside the atlas/],
  ['unordered uv', frameWith({ uv: [0.5, 0, 0, 0.5] }), /sprites\.ui\.panel\.uv must be/],
  ['uv range', frameWith({ uv: [0, 0, 1.5, 0.5] }), /sprites\.ui\.panel\.uv must be/],
  ['frame key', frameWith({ frame: { x: 0, y: 0, w: 16 } }), /missing required field 'h'/],
  [
    'nine-slice zero center',
    frameWith({ nineSlice: { left: 8, right: 8, top: 2, bottom: 2 } }),
    /nineSlice margins exceed sprite dimensions/,
  ],
  [
    'nine-slice negative',
    frameWith({ nineSlice: { left: -1, right: 2, top: 2, bottom: 2 } }),
    /nineSlice\.left is not a valid index/,
  ],
  [
    'nine-slice unknown field',
    frameWith({ nineSlice: { left: 2, right: 2, top: 2, bottom: 2, extra: 1 } }),
    /nineSlice has unknown field 'extra'/,
  ],
];

// 1. Public target contract rejects retired engines before emitting files.
{
  assert.throws(() => generateRuntimeSdk('unity'), /Unsupported SDK target "unity"/);
  assert.throws(() => generateRuntimeSdk('godot'), /Unsupported SDK target "godot"/);
  const wire = JSON.parse(JSON.stringify(VALID)) as unknown;
  const manifest = readGameAssetsManifest(wire);
  assert.equal(manifest, wire);
  assert.equal(readGameAssetManifest(wire), wire);
  assert.throws(
    () =>
      readGameAssetsManifest(null, (m) => {
        throw new Error(`custom: ${m}`);
      }),
    /^Error: custom: manifest must/,
  );

  const doc = readSpriteAtlas(JSON.parse(JSON.stringify(ATLAS)) as unknown);
  assert.deepEqual(doc.sprites['ui.panel']?.uv, [0, 0, 0.5, 0.5]);
  for (const [label, bad, pattern] of BAD_ATLASES) {
    assert.throws(() => readSpriteAtlas(bad), pattern, label);
  }
}

const testThreeRejectsBeforeLoading = async (): Promise<void> => {
  let textureLoads = 0;
  const textureLoader = {
    loadAsync: async () => {
      textureLoads += 1;
      return new THREE.Texture();
    },
  };
  for (const [label, bad, pattern] of [BAD_ATLASES[0]!, BAD_ATLASES[4]!]) {
    const runtime = createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifestUrl: MANIFEST_URL,
      textureLoader,
      fetchFn: async (url) =>
        new Response(JSON.stringify(String(url) === MANIFEST_URL ? VALID : bad)),
    });
    await assert.rejects(runtime.loadSpriteAtlas(), pattern, label);
    runtime.dispose();
  }
  const broken = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: MANIFEST_URL,
    fetchFn: async () => new Response(JSON.stringify({ ...VALID, version: 2 })),
    textureLoader,
  });
  await assert.rejects(broken.loadSprite('ui.panel'), /manifest\.version is not a valid const/);
  broken.dispose();
  assert.equal(textureLoads, 0);
};

const checkManifestCase = async ({ label, json, diagnostic }: ManifestCase): Promise<void> => {
  const doc: unknown = JSON.parse(json);
  if (diagnostic) {
    assert.throws(() => readGameAssetsManifest(doc), diagnostic, `spec: ${label}`);
    assert.throws(() => readGameAssetManifest(doc), diagnostic, `pack: ${label}`);
  } else {
    assert.equal(readGameAssetsManifest(doc), doc, `spec: ${label}`);
    assert.equal(readGameAssetManifest(doc), doc, `pack: ${label}`);
  }
  let textureLoads = 0;
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: MANIFEST_URL,
    fetchFn: async () => new Response(json),
    textureLoader: {
      loadAsync: async () => {
        textureLoads++;
        return new THREE.Texture();
      },
    },
  });
  try {
    if (diagnostic)
      await assert.rejects(runtime.loadSprite('ui.panel'), diagnostic, `three: ${label}`);
    else assert.equal((await runtime.loadSprite('ui.panel')).id, 'ui.panel', `three: ${label}`);
    assert.equal(textureLoads, diagnostic ? 0 : 1, `three texture loads: ${label}`);
  } finally {
    runtime.dispose();
  }
};

const RATE = GAME_WIRE_LIMITS.soundSampleRate;
const durationManifest = (samples: readonly (readonly [number, number])[]) => {
  const variants = samples.map(([frames, durationSeconds], i) => ({
    id: `variant${i}`,
    file: `audio/ping${i}.wav`,
    durationSeconds,
    frames,
    sampleRate: RATE,
    channels: 1 as const,
    playback: { kind: 'oneshot' as const },
    stream: frames >= GAME_WIRE_LIMITS.soundStreamMinSeconds * RATE,
  }));
  return {
    format: 'ashfox-game-assets' as const,
    version: 1 as const,
    assets: [
      {
        id: 'sfx.ping',
        kind: 'sound' as const,
        codec: 'wav' as const,
        variants,
        files: variants.map(({ file, frames }) => ({
          path: file,
          sha256: '0'.repeat(64),
          byteLength: 44 + frames * 2,
        })),
      },
    ],
  };
};

const testSoundDuration = async (): Promise<void> => {
  const valid: (readonly [number, number])[] = [
    ...[1, 2399, 24001, 288000, GAME_WIRE_LIMITS.soundMaxFrames].map((f) => [f, f / RATE] as const),
    ...[1, 2399, 24001].map((f) => [f, Number((f / RATE).toPrecision(14))] as const),
    [1, 0.5 / RATE],
    [24000, 23999.5 / RATE],
    [24001, 24000.5 / RATE],
    [24000, 24000.499999 / RATE],
    [1440000, 1440000.499999 / RATE],
  ];
  const doc = durationManifest(valid);
  const json = JSON.stringify(doc);
  const expected = durationManifest(valid.map(([f]) => [f, f / RATE]));
  assert.deepEqual(readGameAssetsManifest(doc), expected);
  assert.equal(JSON.stringify(doc), json);
  assert.deepEqual(readGameAssetManifest(doc), expected);

  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: MANIFEST_URL,
    fetchFn: async () => new Response(json),
  });
  try {
    assert.deepEqual(
      (await runtime.getManifest()).assets[0]!.variants,
      expected.assets[0]!.variants,
    );
  } finally {
    runtime.dispose();
  }

  const mismatch = durationManifest([[24000, 23999.5 / RATE]]);
  mismatch.assets[0]!.files[0]!.byteLength += 2;
  const mismatchJson = JSON.stringify(mismatch);
  assert.throws(() => readGameAssetManifest(mismatch), /WAV frame count mismatch/);
  assert.equal(JSON.stringify(mismatch), mismatchJson);

  for (const [f, seconds] of [
    [24000, 0.75],
    [1, 0.499999 / RATE],
    [24000, 23999.499999 / RATE],
    [24000, 24000.5 / RATE],
    [24001, 24001.500001 / RATE],
    [1440000, 1440000.5 / RATE],
    [1, Number.MAX_VALUE],
  ] as const) {
    const bad = durationManifest([
      [24001, 0.50002083333333],
      [f, seconds],
    ]);
    const badJson = JSON.stringify(bad);
    assert.throws(() => readGameAssetsManifest(bad), /durationSeconds must equal frames \/ 48000$/);
    assert.throws(() => readGameAssetManifest(bad), /durationSeconds must equal frames \/ 48000$/);
    assert.equal(JSON.stringify(bad), badJson);
  }
};

const makeAsub = (
  subRes: number,
  records: readonly (readonly [number, number, number, number, number])[],
  patch?: { magic?: readonly number[]; version?: number; count?: number; bytes?: number },
): Uint8Array => {
  const count = patch?.count ?? records.length;
  const buf = new Uint8Array(patch?.bytes ?? 12 + records.length * 12);
  const view = new DataView(buf.buffer);
  buf.set(patch?.magic ?? [65, 83, 85, 66], 0);
  if (buf.byteLength >= 6) view.setUint16(4, patch?.version ?? 1, true);
  if (buf.byteLength >= 8) view.setUint16(6, subRes, true);
  if (buf.byteLength >= 12) view.setUint32(8, count, true);
  records.forEach(([cell, flags, sky, floorY, ceilY], i) => {
    const o = 12 + i * 12;
    if (o + 12 > buf.byteLength) return;
    view.setUint16(o, cell, true);
    view.setUint8(o + 2, flags);
    view.setUint8(o + 3, sky);
    view.setFloat32(o + 4, floorY, true);
    view.setFloat32(o + 8, ceilY, true);
  });
  return buf;
};

const testAsubConformance = async (): Promise<void> => {
  const records: readonly (readonly [number, number, number, number, number])[] = [
    [0, 3, 64, 1.3, 5.7],
    [0, 5, 191, -8.25, -3.1],
    [3, 0, 255, 2.5, 6.2],
  ];
  const valid = makeAsub(2, records);
  const empty = makeAsub(2, []);
  const invalid: readonly (readonly [string, Uint8Array])[] = [
    ['empty', new Uint8Array(0)],
    ['short header 1', new Uint8Array(1)],
    ['short header 11', new Uint8Array(11)],
    ['bad magic 0', makeAsub(2, [], { magic: [66, 83, 85, 66] })],
    ['bad magic 1', makeAsub(2, [], { magic: [65, 84, 85, 66] })],
    ['bad magic 2', makeAsub(2, [], { magic: [65, 83, 86, 66] })],
    ['bad magic 3', makeAsub(2, [], { magic: [65, 83, 85, 67] })],
    ['version 0', makeAsub(2, [], { version: 0 })],
    ['version 2', makeAsub(2, [], { version: 2 })],
    ['subRes 0', makeAsub(0, [])],
    ['truncated count 1 at 12', makeAsub(2, [], { count: 1, bytes: 12 })],
    ['truncated count 1 at 23', makeAsub(2, [], { count: 1, bytes: 23 })],
    ['truncated count 3 at 47', makeAsub(2, records, { count: 3, bytes: 47 })],
    ['overflow count int32', makeAsub(2, [], { count: 0x15555556, bytes: 12 })],
    ['overflow count u32max', makeAsub(2, [], { count: 0xffffffff, bytes: 12 })],
  ];
  const f32 = Math.fround;
  assert.equal(
    readAsubSubData(undefined, () => 0),
    undefined,
  );
  assert.equal(decodeAshfoxSubSpans(undefined), undefined);
  for (const [label, bytes] of invalid) {
    assert.equal(
      readAsubSubData(bytes, () => 0),
      undefined,
      `spec reject ${label}`,
    );
    assert.equal(decodeAshfoxSubSpans(bytes), undefined, `three reject ${label}`);
  }
  const emptyDecoded = decodeAshfoxSubSpans(empty);
  assert.equal(emptyDecoded?.subRes, 2);
  assert.equal(emptyDecoded?.byCell.size, 0);

  const padded = new Uint8Array(valid.byteLength + 7);
  padded.set(valid, 3);
  const subData = decodeAshfoxSubSpans(padded.subarray(3, 3 + valid.byteLength))!;
  assert.equal(subData.subRes, 2);
  assert.deepEqual(subData.byCell.get(0), [
    {
      cellIdx: 0,
      walkable: true,
      portal: true,
      road: false,
      skyAccess: 64 / 255,
      floorY: f32(1.3),
      ceilingY: f32(5.7),
    },
    {
      cellIdx: 0,
      walkable: true,
      portal: false,
      road: true,
      skyAccess: 191 / 255,
      floorY: f32(-8.25),
      ceilingY: f32(-3.1),
    },
  ]);
  assert.deepEqual(subData.byCell.get(3), [
    {
      cellIdx: 3,
      walkable: false,
      portal: false,
      road: false,
      skyAccess: 1,
      floorY: f32(2.5),
      ceilingY: f32(6.2),
    },
  ]);

  const manifest: AshfoxWorldManifest = {
    schemaVersion: 1,
    id: 'asub_fixture',
    size: 64,
    chunkSize: 64,
    chunksPerAxis: 1,
    seaLevel: 0,
    heightMin: -10,
    heightMax: 10,
    heightBin: {
      layout: 'column_top_u16',
      samplesPerAxis: 2,
      spacing: 32,
      decodeMin: -10,
      decodeMax: 10,
    },
    chunks: [],
  };
  const shelter = readAsubSubData(valid, (_c, _f, _s, floorY, ceilingY) => ({
    floorY,
    ceilingY,
  }))!;
  const shelterChunk: WetShelterChunk = { cx: 0, cz: 0, boxColliders: [], subData: shelter };
  assert.equal(queryChunkWetExposure(shelterChunk, manifest, -16, 2.0, -16), 0);
  assert.equal(queryChunkWetExposure(shelterChunk, manifest, -16, -6.0, -16), 0);
  assert.equal(queryChunkWetExposure(shelterChunk, manifest, -16, 10.0, -16), 1);
  assert.equal(queryChunkWetExposure(shelterChunk, manifest, 16, 2.0, -16), 1);
  assert.equal(queryChunkOccluderTop(shelterChunk, manifest, -16, -16), f32(5.7));
  assert.equal(queryChunkOccluderTop(shelterChunk, manifest, 16, -16), -Infinity);

  const threeChunk: AshfoxWorldChunkHandle = {
    cx: 0,
    cz: 0,
    root: new THREE.Object3D(),
    boxColliders: [],
    meta: {
      cx: 0,
      cz: 0,
      boundsMin: [-32, -10, -32],
      boundsMax: [32, 10, 32],
      heightMin: -10,
      heightMax: 10,
    },
    subData,
  };
  const upper = sampleSubVerticalSpanAt(threeChunk, manifest, -16, -16, 2.0)!;
  assert.equal(upper.subterranean, true);
  assert.equal(upper.floorY, f32(1.3));
  assert.equal(upper.skyAccess, 64 / 255);
  const lower = sampleSubVerticalSpanAt(threeChunk, manifest, -16, -16, -6.0)!;
  assert.equal(lower.floorY, f32(-8.25));
  assert.equal(lower.skyAccess, 191 / 255);
  assert.equal(queryChunkWalkableAt(threeChunk, manifest, -16, -16, 2.0), true);
  assert.equal(queryChunkWalkableAt(threeChunk, manifest, 16, 16, 3.0), false);
  const d =
    '{"cx":0,"cz":0,"boundsMin":[-32,-10,-32],"boundsMax":[32,10,32],"heightMin":-10,"heightMax":10,"navRes":8,"subBinPath":"c.sub.bin"}';
  let mode = '404';
  const fetchFn = (async (u: RequestInfo | URL) => {
    const s = String(u);
    if (s.endsWith('.json')) return Response.json({ ...manifest, chunks: [JSON.parse(d)] });
    if (mode === 'net') throw new TypeError('offline');
    if (mode === '404') return new Response(null, { status: 404 });
    const sub = (mode === 'badSub' ? invalid[3]![1] : empty).slice().buffer;
    return new Response(s.endsWith('sub.bin') ? sub : new Uint8Array(8));
  }) as typeof fetch;
  const loader = { loadAsync: async () => ({ scene: new THREE.Group(), animations: [] }) as never };
  const rt = createAshfoxRuntime({ scene: new THREE.Scene(), loader, fetchFn });
  for (mode of ['404', 'net', 'badSub', 'ok']) {
    const w = await rt.loadWorld('https://x/w.world.json');
    if (mode === 'ok') assert.equal((await w.loadChunk(0, 0))!.subData?.byCell.size, 0);
    else await assert.rejects(() => w.loadChunk(0, 0));
    assert.equal(w.getLoadedChunks().length, mode === 'ok' ? 1 : 0, mode);
    w.dispose();
  }
};

const testManifestParity = async (): Promise<void> => {
  await testSoundDuration();
  const cases = [...manifestCases(), ...(await compiledManifests())];
  for (const entry of cases) await checkManifestCase(entry);
  await testAsubConformance();
  {
    const base = worldDataFixture(wetFixture().manifest, {
      residentModels: ['miner'],
      ambientEmitters: [],
    });
    assert.equal(readWorldManifest(base).seaLevel, 2);
    assert.throws(
      () => readWorldManifest({ ...base, worldState: { urbanStageLighting: 'yes' } }),
      /urbanStageLighting/,
    );
    const grid = createEmptyElevationGrid(-32, -32, 32, 32);
    assert.equal(resolveCameraWaterSample(grid, { x: 0, y: -5, z: 0 }, 2).submerged, false);
    stampWaterTriCells(grid, 0, 0, 3.5, 0, 0, 3.5, 2);
    assert.deepEqual(
      [
        [1, 1, 1],
        [1, 3, 1],
        [4.1, -5, 1],
      ].map(([x, y, z]) => resolveCameraWaterSample(grid, { x: x!, y: y!, z: z! }, 2).submerged),
      [true, false, false],
    );
  }
  await checkNativeWetBinding(nativeTools());
};

registerTest(Promise.all([testThreeRejectsBeforeLoading(), testManifestParity()]));
