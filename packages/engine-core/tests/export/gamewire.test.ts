import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import { buildGodotWire } from '../../src/sdk/godot/worldWire';
import { buildUnityWire } from '../../src/sdk/unity/worldWire';
import { readGameAssetsManifest, readSpriteAtlas } from '../../src/sdk/gameManifest';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { VALID, manifestCases, type ManifestCase } from '../support/gamecases';
import { godotValidator } from '../support/nativewire/godot';
import { unityValidator } from '../support/nativewire/csharp';
import { compiledManifests } from '../support/compiledwire';
import { nativeTools, checkNativeWire, checkNativeWetBinding } from '../support/nativewire/native';
import { ambienceManifestCases } from '../support/worldcases';
import type { ManifestValidator } from '../support/nativewire/source';
import type { AshfoxSoundVariant } from '../../../../packages/library/sdk/three/core/types';
import {
  GAME_WIRE_LIMITS,
  type GameSoundVariant,
} from '../../../../packages/library/sdk/spec/gameManifest';

type Doc = Record<string, unknown>;
const MANIFEST_URL = 'https://fixture.invalid/assets.json';

type Assert<T extends true> = T;
type Rejects<T> = T extends AshfoxSoundVariant ? false : true;
type SoundVariantMatchesSpec = Assert<GameSoundVariant extends AshfoxSoundVariant ? true : false>;
type SpecMatchesSoundVariant = Assert<AshfoxSoundVariant extends GameSoundVariant ? true : false>;
type RequiredFrames = Assert<Rejects<Omit<GameSoundVariant, 'frames'>>>;
type RequiredPlayback = Assert<Rejects<Omit<GameSoundVariant, 'playback'>>>;
type RequiredDuration = Assert<Rejects<Omit<GameSoundVariant, 'durationSeconds'>>>;
type RequiredRate = Assert<Rejects<Omit<GameSoundVariant, 'sampleRate'>>>;
type RequiredChannels = Assert<Rejects<Omit<GameSoundVariant, 'channels'>>>;
type RequiredStream = Assert<Rejects<Omit<GameSoundVariant, 'stream'>>>;
type NoWavOverride = Assert<Rejects<Omit<GameSoundVariant, 'codec'> & { codec: 'wav' }>>;
type NoPartialLoop = Assert<
  Rejects<Omit<GameSoundVariant, 'playback'> & { playback: { kind: 'loop' } }>
>;

const testManifestRoundtrip = (): void => {
  const wire = JSON.parse(JSON.stringify(VALID)) as unknown;
  const manifest = readGameAssetsManifest(wire);
  assert.equal(manifest, wire, 'the reader returns the validated document itself');
  assert.deepEqual(
    manifest.assets.map((asset) => asset.kind),
    ['sprite', 'model', 'structure', 'vfx', 'world', 'sound'],
  );
  assert.equal(manifest.spriteAtlas?.manifest.path, 'sprites/atlas.json');
  assert.equal(
    readGameAssetManifest(wire),
    wire,
    'pack reader accepts identical canonical manifest',
  );
  const custom = (message: string): never => {
    throw new Error(`custom: ${message}`);
  };
  assert.throws(() => readGameAssetsManifest(null, custom), /^Error: custom: manifest must/);
};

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
const atlasWith = (patch: Doc): Doc => ({
  ...structuredClone(ATLAS),
  ...patch,
});
const frameWith = (patch: Doc): Doc => {
  const sprites = structuredClone(ATLAS.sprites) as Record<string, Doc>;
  return atlasWith({
    sprites: { 'ui.panel': { ...sprites['ui.panel'], ...patch } },
  });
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
  ['nine-slice', frameWith({ nineSlice: { left: 1 } }), /nineSlice is missing required/],
  [
    'nine-slice zero-width center',
    frameWith({ nineSlice: { left: 8, right: 8, top: 2, bottom: 2 } }),
    /nineSlice margins exceed sprite dimensions/,
  ],
  [
    'nine-slice zero-height center',
    frameWith({ nineSlice: { left: 2, right: 2, top: 8, bottom: 8 } }),
    /nineSlice margins exceed sprite dimensions/,
  ],
  [
    'nine-slice negative',
    frameWith({ nineSlice: { left: -1, right: 2, top: 2, bottom: 2 } }),
    /nineSlice\.left is not a valid index/,
  ],
  [
    'nine-slice fractional',
    frameWith({ nineSlice: { left: 1.5, right: 2, top: 2, bottom: 2 } }),
    /nineSlice\.left is not a valid index/,
  ],
  [
    'nine-slice unknown field',
    frameWith({
      nineSlice: { left: 2, right: 2, top: 2, bottom: 2, extra: 1 },
    }),
    /nineSlice has unknown field 'extra'/,
  ],
];

const testSpriteAtlas = (): void => {
  const doc = readSpriteAtlas(JSON.parse(JSON.stringify(ATLAS)) as unknown);
  assert.deepEqual(doc.sprites['ui.panel']?.uv, [0, 0, 0.5, 0.5]);
  const oneTexelCenter = readSpriteAtlas(
    frameWith({ nineSlice: { left: 8, right: 7, top: 8, bottom: 7 } }),
  );
  assert.deepEqual(oneTexelCenter.sprites['ui.panel']?.nineSlice, {
    left: 8,
    right: 7,
    top: 8,
    bottom: 7,
  });
  for (const [label, bad, pattern] of BAD_ATLASES) {
    assert.throws(() => readSpriteAtlas(bad), pattern, label);
    assert.throws(() => readSpriteAtlas(bad), /^Error: Sprite atlas: /, `${label} prefix`);
  }
};

const testThreeRejectsBeforeLoading = async (): Promise<void> => {
  let textureLoads = 0;
  const textureLoader = {
    loadAsync: async () => {
      textureLoads += 1;
      return new THREE.Texture();
    },
  };
  for (const [label, bad, pattern] of BAD_ATLASES) {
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
  assert.equal(textureLoads, 0, 'no texture is loaded for a rejected manifest or atlas');
};

const checkThreeManifest = async ({ label, json, diagnostic }: ManifestCase): Promise<void> => {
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

const checkManifest = ({ label, json, diagnostic }: ManifestCase): void => {
  const doc: unknown = JSON.parse(json);
  if (diagnostic) {
    assert.throws(() => readGameAssetsManifest(doc), diagnostic, `spec: ${label}`);
    assert.throws(() => readGameAssetManifest(doc), diagnostic, `pack: ${label}`);
  } else {
    assert.equal(readGameAssetsManifest(doc), doc, `spec: ${label}`);
    assert.equal(readGameAssetManifest(doc), doc, `pack: ${label}`);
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

const testAcceptedSoundDuration = async (
  validators: readonly ManifestValidator[],
  godotDocument: () => string,
): Promise<void> => {
  const frames = [1, 2399, 24001, 288000, GAME_WIRE_LIMITS.soundMaxFrames];
  const valid: (readonly [number, number])[] = frames.map((f) => [f, f / RATE]);
  // Model the last-bit disagreement of a decimal parser, not just the JS producer.
  for (const f of [1, 2399, 24001]) {
    const roundedDecimal = Number((f / RATE).toPrecision(14));
    assert.notEqual(roundedDecimal, f / RATE);
    valid.push([f, roundedDecimal]);
  }
  // Positive half-frame ties round up, including odd/even neighbors in .NET.
  valid.push(
    [1, 0.5 / RATE],
    [24000, 23999.5 / RATE],
    [24001, 24000.5 / RATE],
    [24000, 24000.499999 / RATE],
    [1440000, 1440000.499999 / RATE],
  );
  const doc = durationManifest(valid);
  const json = JSON.stringify(doc);
  const expected = durationManifest(valid.map(([f]) => [f, f / RATE]));
  for (const validate of validators) assert.equal(validate(json), null);
  assert.equal(godotDocument(), JSON.stringify(expected), 'Godot exposes frame-derived durations');
  assert.deepEqual(readGameAssetsManifest(doc), expected);
  assert.equal(JSON.stringify(doc), json, 'wire reader preserves the supplied document');
  assert.deepEqual(readGameAssetManifest(doc), expected);
  assert.equal(JSON.stringify(doc), json, 'pack reader preserves the supplied document');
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
};

const testFrozenSuppliedSoundDuration = async (): Promise<void> => {
  const doc = durationManifest([[24000, 23999.5 / RATE]]);
  const asset = doc.assets[0]!;
  Object.freeze(asset.variants[0]);
  Object.freeze(asset.variants);
  Object.freeze(asset);
  const supplied = Object.freeze({
    ...doc,
    assets: Object.freeze(doc.assets),
    baseUrl: MANIFEST_URL,
  });
  const json = JSON.stringify(supplied);
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: supplied,
  });
  try {
    assert.deepEqual(await runtime.getManifest(), {
      ...durationManifest([[24000, 24000 / RATE]]),
      baseUrl: MANIFEST_URL,
    });
    assert.equal(JSON.stringify(supplied), json, 'supplied manifest remains unchanged');
  } finally {
    runtime.dispose();
  }
};

const testPackRejectedSoundDuration = (): void => {
  const doc = durationManifest([[24000, 23999.5 / RATE]]);
  doc.assets[0]!.files[0]!.byteLength += 2;
  const json = JSON.stringify(doc);
  // The wire accepts and normalizes this duration, but pack-only WAV integrity rejects it.
  assert.doesNotThrow(() => readGameAssetsManifest(JSON.parse(json)));
  assert.throws(() => readGameAssetManifest(doc), /WAV frame count mismatch/);
  assert.equal(JSON.stringify(doc), json, 'pack rejection must not normalize the input');
};

const testRejectedSoundDuration = (
  validators: readonly ManifestValidator[],
  godotDocument: () => string,
): void => {
  const invalid = [
    [24000, 0.75], // Unchanged conformance corpus mismatch.
    [1, 0.499999 / RATE],
    [24000, 23999.499999 / RATE],
    [24000, 24000.5 / RATE],
    [24001, 24001.500001 / RATE],
    [1440000, 1440000.5 / RATE],
    [1, Number.MAX_VALUE],
  ] as const;
  const diagnostic = /durationSeconds must equal frames \/ 48000$/;
  for (const [f, seconds] of invalid) {
    const doc = durationManifest([
      [24001, 0.50002083333333],
      [f, seconds],
    ]);
    const json = JSON.stringify(doc);
    for (const validate of validators) assert.match(validate(json) ?? '', diagnostic);
    assert.equal(godotDocument(), json, 'Godot does not normalize a rejected manifest');
    assert.throws(() => readGameAssetsManifest(doc), diagnostic);
    assert.throws(() => readGameAssetManifest(doc), diagnostic);
    assert.equal(
      JSON.stringify(doc),
      json,
      'a rejected document must retain its original durations',
    );
  }
};

const testSoundDuration = async (gd: string, cs: string): Promise<void> => {
  let godotDocument = '';
  const validators = [
    godotValidator(gd, (doc) => {
      godotDocument = JSON.stringify(doc);
    }),
    unityValidator(cs),
  ];
  await testAcceptedSoundDuration(validators, () => godotDocument);
  await testFrozenSuppliedSoundDuration();
  testRejectedSoundDuration(validators, () => godotDocument);
  testPackRejectedSoundDuration();
};

const testNativeToolchainRequirement = (): void => {
  // CI runners are POSIX hosts; isolate PATH so developer installations cannot mask a missing tool.
  if (process.platform === 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-native-probe-'));
  const previous = { CI: process.env.CI, PATH: process.env.PATH };
  const writeProbe = (name: string, version: string): void => {
    fs.writeFileSync(path.join(root, name), '#!/bin/sh\necho "' + version + '"\n', {
      mode: 0o755,
    });
  };
  const check = nativeTools;
  try {
    process.env.PATH = root;
    delete process.env.CI;
    assert.doesNotThrow(check, 'missing toolchains are allowed locally');
    process.env.CI = '';
    assert.throws(check, /CI native wire conformance requires Godot 4/);
    process.env.CI = 'true';
    assert.throws(check, /CI native wire conformance requires Godot 4/);
    writeProbe('godot4', '3.5.3.stable');
    assert.throws(check, /CI native wire conformance requires Godot 4/);
    writeProbe('godot4', '4.5.1.stable.official');
    assert.throws(check, /CI native wire conformance requires \.NET SDK/);
    writeProbe('dotnet', '');
    assert.throws(check, /CI native wire conformance requires \.NET SDK/);
    writeProbe('dotnet', '5.0.408');
    assert.throws(check, /CI native wire conformance requires \.NET SDK/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const testManifestParity = async (): Promise<void> => {
  const gd = buildGodotWire();
  const cs = buildUnityWire();
  await testSoundDuration(gd, cs);
  // The standalone wire sections are the exact bytes compiled into the SDK runtime.
  const godot = generateRuntimeSdk('godot').find(
    (f) => f.fileName === 'ashfox_runtime.gd',
  )!.content;
  const unity = generateRuntimeSdk('unity').find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  assert.ok(godot.includes(gd));
  assert.ok(unity.includes(cs));
  assert.match(godot, /AshfoxGameWire\.manifest_error\(parsed\)/);
  assert.match(unity, /AshfoxGameWire\.ManifestError\(json\)/);
  assert.match(unity, /AshfoxSoundVariant\s*\{[^}]*public float durationSeconds;/);
  assert.match(
    unity,
    /variants\[i\]\.durationSeconds = \(float\)AshfoxGameWire\.SoundDurationSeconds\(\(double\)variant\["frames"\]\);/,
  );
  const validators = [
    ['godot', godotValidator(gd)],
    ['unity', unityValidator(cs)],
  ] as const;
  const cases = [...manifestCases(), ...(await compiledManifests())];
  for (const entry of cases) {
    checkManifest(entry);
    for (const [engine, validate] of validators) {
      const error = validate(entry.json);
      if (entry.diagnostic)
        assert.match(error ?? '', entry.diagnostic, `${engine}: ${entry.label}`);
      else assert.equal(error, null, `${engine}: ${entry.label}`);
    }
    await checkThreeManifest(entry);
  }
  // Prove that the harness observes the actual predicate, not a duplicate spec implementation.
  const unsafe = cases.find((c) => c.label === 'structure unsafe dimension')!;
  const gdMutant = gd.replace(' and float(v) <= float(9007199254740991)', '');
  const csMutant = cs.replace(' && d <= 9007199254740991d', '');
  assert.notEqual(gdMutant, gd);
  assert.notEqual(csMutant, cs);
  assert.equal(godotValidator(gdMutant)(unsafe.json), null);
  assert.equal(unityValidator(csMutant)(unsafe.json), null);
  assert.throws(
    () => godotValidator(gd.replace('return _is_num(v) and', 'return unsupported(v) and')),
    /Unsupported native identifier/,
  );
  assert.throws(
    () => unityValidator(cs.replace('Math.Floor(d)', 'Math.Unsupported(d)')),
    /Unsupported native member/,
  );
  const tools = nativeTools();
  checkNativeWire(tools, gd, cs, cases);
  checkNativeWire(tools, gd, cs, ambienceManifestCases, 'world');
  checkNativeWetBinding(tools);
  // CI requires the real engines. Prove a native-only mutation is rejected at the numeric boundary.
  if (process.env.CI !== undefined) {
    assert.throws(
      () => checkNativeWire(tools, gdMutant, cs, [unsafe]),
      /godot4?: structure unsafe dimension/,
    );
    assert.throws(
      () => checkNativeWire(tools, gd, csMutant, [unsafe]),
      /dotnet: structure unsafe dimension/,
    );
  }
};

testManifestRoundtrip();
testSpriteAtlas();
testNativeToolchainRequirement();
const pending = Promise.all([testThreeRejectsBeforeLoading(), testManifestParity()]);
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
