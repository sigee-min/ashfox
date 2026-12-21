import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import { buildGodotWire, buildUnityWire } from '../../src/sdk/worldWire';
import { readGameAssetsManifest, readSpriteAtlas } from '../../src/sdk/gameManifest';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { VALID, manifestCases, type ManifestCase } from '../support/gamecases';
import { compiledManifests } from '../support/compiledwire';
import { registerTest } from '../support/pending';
import {
  nativeTools,
  checkNativeWire,
  checkNativeWetBinding,
  worldDataFixture,
  type SoundDurationVectors,
} from '../support/nativewire/native';
import { wetFixture } from '../support/nativewire/wetfixture';
import { ambienceManifestCases } from '../support/worldcases';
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
import { createWorldStreamer } from '../../../../packages/library/sdk/three/core/worldStream';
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

// 1. Manifest + sprite atlas roundtrip & fail-closed rejection.
{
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

const testSoundDuration = async (): Promise<SoundDurationVectors> => {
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

  // Pack-only WAV integrity rejects mismatched byteLength without mutating input.
  const mismatch = durationManifest([[24000, 23999.5 / RATE]]);
  mismatch.assets[0]!.files[0]!.byteLength += 2;
  const mismatchJson = JSON.stringify(mismatch);
  assert.throws(() => readGameAssetManifest(mismatch), /WAV frame count mismatch/);
  assert.equal(JSON.stringify(mismatch), mismatchJson);

  const rejectedJsons: string[] = [];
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
    rejectedJsons.push(badJson);
    assert.throws(() => readGameAssetsManifest(bad), /durationSeconds must equal frames \/ 48000$/);
    assert.throws(() => readGameAssetManifest(bad), /durationSeconds must equal frames \/ 48000$/);
    assert.equal(JSON.stringify(bad), badJson);
  }
  return { acceptedJson: json, expectedJson: JSON.stringify(expected), rejectedJsons };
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

const testAsubConformance = async (tools: ReturnType<typeof nativeTools>): Promise<void> => {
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
  const noop = () => undefined;
  const acquire = async () => ({ scene: new THREE.Group(), animations: [] });
  const instantiate = async () => ({ template: await acquire(), root: new THREE.Group() });
  const templates = {
    acquire,
    instantiate,
    retain: noop,
    release: noop,
    invalidate: noop,
    dispose: noop,
    size: () => 0,
  };
  const mkStream = (
    chunks: AshfoxWorldManifest['chunks'],
    fetchFn: typeof fetch,
    signal?: AbortSignal,
  ) =>
    createWorldStreamer({
      manifest: { ...manifest, chunks },
      worldBaseUrl: 'https://x/w.world.json',
      templates,
      fetchFn,
      signal,
      root: new THREE.Group(),
      waterMeshes: new Set(),
      floraTimeUniform: { value: 0 },
      floraClones: new Map(),
      streamSidecars: true,
      getRenderer: () => undefined,
      getAtmosphere: () => undefined,
      adoptExportedConfig: noop,
      onCommitBatch: noop,
      isDisposed: () => false,
      bindWindowMaterials: noop,
    });
  const omit = mkStream(
    [
      {
        cx: 0,
        cz: 0,
        boundsMin: [-32, -10, -32],
        boundsMax: [32, 10, 32],
        heightMin: undefined as never,
        heightMax: undefined as never,
      },
    ],
    async () => {
      throw new Error('unexpected');
    },
  );
  const oh = (await omit.loadChunk(0, 0))!;
  assert.ok(oh.navBytes === undefined && oh.heightBytes === undefined && oh.subData === undefined);
  omit.dispose();
  const decl = [
    {
      cx: 0,
      cz: 0,
      boundsMin: [-32, -10, -32] as const,
      boundsMax: [32, 10, 32] as const,
      heightMin: -10,
      heightMax: 10,
      navRes: 8,
      subBinPath: 'chunks/c_0_0.sub.bin',
    },
  ];
  let mode: '404' | 'net' | 'badNav' | 'badH' | 'badSub' | 'ok' = '404';
  const st = mkStream(decl, (async (u: RequestInfo | URL) => {
    if (mode === 'net') throw new TypeError('offline');
    if (mode === '404') return new Response(null, { status: 404 });
    if (String(u).endsWith('.nav.bin'))
      return new Response(new Uint8Array(mode === 'badNav' ? 1 : 8));
    if (String(u).endsWith('.height.bin'))
      return new Response(new Uint8Array(mode === 'badH' ? 2 : 8));
    return new Response((mode === 'badSub' ? invalid[3]![1] : empty).slice().buffer);
  }) as typeof fetch);
  for (mode of ['404', 'net', 'badNav', 'badH', 'badSub'] as const) {
    await assert.rejects(() => st.loadChunk(0, 0));
    assert.equal(st.loaded.size, 0, mode);
  }
  mode = 'ok';
  assert.equal((await st.loadChunk(0, 0))!.subData?.byCell.size, 0);
  st.dispose();
  const ac = new AbortController();
  const ab = mkStream(
    decl,
    async () => {
      ac.abort();
      throw Object.assign(new Error('x'), { name: 'AbortError' });
    },
    ac.signal,
  );
  assert.ok((await ab.loadChunk(0, 0)) === undefined && ab.loaded.size === 0);
  ab.dispose();

  if (!tools.command && !tools.framework) return;
  const payload = JSON.stringify({
    valid: Buffer.from(valid).toString('base64'),
    empty: Buffer.from(empty).toString('base64'),
    invalid: invalid.map(([label, bytes]) => ({
      label,
      b64: Buffer.from(bytes).toString('base64'),
    })),
    f0: f32(1.3),
    c0: f32(5.7),
    f1: f32(-8.25),
    c1: f32(-3.1),
    f2: f32(2.5),
    c2: f32(6.2),
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-native-asub-'));
  const runChecked = (cmd: string, args: string[]) => {
    const res = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', timeout: 120000 });
    assert.ifError(res.error);
    assert.equal(res.status, 0, `${cmd}: ${res.stdout}\n${res.stderr}`);
  };
  try {
    fs.writeFileSync(path.join(dir, 'asub.json'), payload);
    if (tools.command) {
      fs.writeFileSync(
        path.join(dir, 'project.godot'),
        'config_version=5\n[application]\nconfig/name="Ashfox ASUB"\n',
      );
      for (const file of generateRuntimeSdk('godot')) {
        fs.writeFileSync(path.join(dir, file.fileName), file.content);
      }
      fs.writeFileSync(
        path.join(dir, 'asub_check.gd'),
        `extends SceneTree
func _initialize() -> void:
\tvar doc = JSON.parse_string(FileAccess.get_file_as_string("res://asub.json"))
\tvar got: Dictionary = AshfoxRuntime.AshfoxWorldHandle._decode_sub_spans(Marshalls.base64_to_raw(doc["valid"]))
\tvar ok: bool = int(got.get("subRes", -1)) == 2 and got.get("byCell", {}).has(0) and got.get("byCell", {}).has(3)
\tif ok:
\t\tvar c0: Array = got["byCell"][0]
\t\tvar c3: Array = got["byCell"][3]
\t\tok = c0.size() == 2 and c3.size() == 1
\t\tok = ok and c0[0]["walkable"] == true and c0[0]["portal"] == true and c0[0]["road"] == false
\t\tok = ok and c0[1]["walkable"] == true and c0[1]["portal"] == false and c0[1]["road"] == true
\t\tok = ok and c3[0]["walkable"] == false and c3[0]["portal"] == false and c3[0]["road"] == false
\t\tok = ok and absf(float(c0[0]["skyAccess"]) - 64.0 / 255.0) < 1e-6 and absf(float(c0[1]["skyAccess"]) - 191.0 / 255.0) < 1e-6 and float(c3[0]["skyAccess"]) == 1.0
\t\tok = ok and absf(float(c0[0]["floorY"]) - float(doc["f0"])) < 1e-5 and absf(float(c0[0]["ceilingY"]) - float(doc["c0"])) < 1e-5
\t\tok = ok and absf(float(c0[1]["floorY"]) - float(doc["f1"])) < 1e-5 and absf(float(c0[1]["ceilingY"]) - float(doc["c1"])) < 1e-5
\t\tok = ok and absf(float(c3[0]["floorY"]) - float(doc["f2"])) < 1e-5 and absf(float(c3[0]["ceilingY"]) - float(doc["c2"])) < 1e-5
\tvar emp: Dictionary = AshfoxRuntime.AshfoxWorldHandle._decode_sub_spans(Marshalls.base64_to_raw(doc["empty"]))
\tok = ok and int(emp.get("subRes", -1)) == 2 and emp.get("byCell", {}).is_empty()
\tfor item in doc["invalid"]:
\t\tvar raw := PackedByteArray() if String(item["b64"]).is_empty() else Marshalls.base64_to_raw(item["b64"])
\t\tok = ok and AshfoxRuntime.AshfoxWorldHandle._decode_sub_spans(raw).is_empty()
\tquit(0 if ok else 1)
`,
      );
      runChecked(tools.command, ['--headless', '--editor', '--path', dir, '--import', '--quit']);
      runChecked(tools.command, [
        '--headless',
        '--path',
        dir,
        '--script',
        'asub_check.gd',
        '--quit-after',
        '200',
      ]);
    }
    if (tools.framework) {
      const fixtureDir = path.join(__dirname, 'fixtures/gamewire');
      fs.writeFileSync(
        path.join(dir, 'NuGet.Config'),
        '<configuration><packageSources><clear /></packageSources></configuration>',
      );
      fs.writeFileSync(
        path.join(dir, 'Asub.csproj'),
        `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>${tools.framework}</TargetFramework><RestoreSources></RestoreSources><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>`,
      );
      fs.writeFileSync(
        path.join(dir, 'UnityStubs.cs'),
        fs.readFileSync(path.join(fixtureDir, 'UnityStubs.cs')),
      );
      for (const file of generateRuntimeSdk('unity')) {
        if (file.fileName.endsWith('.cs')) {
          fs.writeFileSync(path.join(dir, file.fileName), file.content);
        }
      }
      fs.writeFileSync(
        path.join(dir, 'Program.cs'),
        `using System;
using System.IO;
using System.Reflection;
using System.Text.Json;
using Ashfox.Runtime;
using var doc = JsonDocument.Parse(File.ReadAllText("asub.json"));
var r = doc.RootElement;
var m = typeof(AshfoxWorldHandle).GetMethod("DecodeSubSpans", BindingFlags.NonPublic | BindingFlags.Static);
if (m == null) throw new Exception("missing DecodeSubSpans");
AshfoxSubChunkData Dec(string b64) => (AshfoxSubChunkData)m.Invoke(null, new object[] { Convert.FromBase64String(b64) });
void Eq(bool ok, string msg) { if (!ok) throw new Exception(msg); }
var got = Dec(r.GetProperty("valid").GetString());
Eq(got != null && got.subRes == 2 && got.byCell[0].Count == 2 && got.byCell[3].Count == 1, "valid shape");
var a = got.byCell[0][0]; var b = got.byCell[0][1]; var c = got.byCell[3][0];
Eq(a.walkable && a.portal && !a.road && b.walkable && !b.portal && b.road && !c.walkable && !c.portal && !c.road, "flags");
Eq(a.skyAccess == 64 / 255f && b.skyAccess == 191 / 255f && c.skyAccess == 1f, "sky");
Eq(a.floorY == (float)r.GetProperty("f0").GetDouble() && a.ceilingY == (float)r.GetProperty("c0").GetDouble(), "span0");
Eq(b.floorY == (float)r.GetProperty("f1").GetDouble() && b.ceilingY == (float)r.GetProperty("c1").GetDouble(), "span1");
Eq(c.floorY == (float)r.GetProperty("f2").GetDouble() && c.ceilingY == (float)r.GetProperty("c2").GetDouble(), "span2");
var emp = Dec(r.GetProperty("empty").GetString());
Eq(emp != null && emp.subRes == 2 && emp.byCell.Count == 0, "empty");
Eq(m.Invoke(null, new object[] { null }) == null, "null");
foreach (var item in r.GetProperty("invalid").EnumerateArray())
  Eq(Dec(item.GetProperty("b64").GetString()) == null, item.GetProperty("label").GetString());
`,
      );
      runChecked('dotnet', ['run', '--project', 'Asub.csproj']);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const testManifestParity = async (): Promise<void> => {
  const gd = buildGodotWire();
  const cs = buildUnityWire();
  const sound = await testSoundDuration();
  const godot = generateRuntimeSdk('godot').find(
    (f) => f.fileName === 'ashfox_runtime.gd',
  )!.content;
  const unity = generateRuntimeSdk('unity').find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  assert.ok(
    godot.includes(gd) &&
      godot.includes('class AshfoxWorldChunkImport:') &&
      godot.includes('decode_meshopt_triangles_v1') &&
      godot.includes('_read_index_accessor') &&
      godot.includes('comp_type == 5120') &&
      godot.includes('comp_type == 5122'),
  );
  assert.ok(unity.includes(cs));
  const cases = [...manifestCases(), ...(await compiledManifests())];
  for (const entry of cases) await checkManifestCase(entry);

  const unsafe = cases.find((c) => c.label === 'structure unsafe dimension')!;
  const gdMutant = gd.replace(' and float(v) <= float(9007199254740991)', '');
  const csMutant = cs.replace(' && d <= 9007199254740991d', '');
  assert.notEqual(gdMutant, gd);
  assert.notEqual(csMutant, cs);
  const tools = nativeTools();
  await testAsubConformance(tools);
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
  checkNativeWire(tools, gd, cs, cases, ambienceManifestCases, {
    gdMutant,
    csMutant,
    unsafe,
    sound,
  });
  await checkNativeWetBinding(tools);
};

registerTest(Promise.all([testThreeRejectsBeforeLoading(), testManifestParity()]));
