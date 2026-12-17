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
import { compiledManifests } from '../support/compiledwire';
import {
  nativeTools,
  nativeFixtureCommand,
  checkNativeWire,
  checkNativeWetBinding,
  godotSoundVectors,
  type SoundDurationVectors,
} from '../support/nativewire/native';
import { ambienceManifestCases } from '../support/worldcases';
import type { AshfoxSoundVariant } from '../../../../packages/library/sdk/three/core/types';
import {
  GAME_WIRE_LIMITS,
  type GameSoundVariant,
} from '../../../../packages/library/sdk/spec/gameManifest';

type Doc = Record<string, unknown>;
const MANIFEST_URL = 'https://fixture.invalid/manifest.json';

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

const testAcceptedSoundDuration = async (): Promise<{
  acceptedJson: string;
  expectedJson: string;
}> => {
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
  return { acceptedJson: json, expectedJson: JSON.stringify(expected) };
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

const testRejectedSoundDuration = (): readonly string[] => {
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
  const rejectedJsons: string[] = [];
  for (const [f, seconds] of invalid) {
    const doc = durationManifest([
      [24001, 0.50002083333333],
      [f, seconds],
    ]);
    const json = JSON.stringify(doc);
    rejectedJsons.push(json);
    assert.throws(() => readGameAssetsManifest(doc), diagnostic);
    assert.throws(() => readGameAssetManifest(doc), diagnostic);
    assert.equal(
      JSON.stringify(doc),
      json,
      'a rejected document must retain its original durations',
    );
  }
  return rejectedJsons;
};

const testSoundDuration = async (): Promise<SoundDurationVectors> => {
  const { acceptedJson, expectedJson } = await testAcceptedSoundDuration();
  await testFrozenSuppliedSoundDuration();
  const rejectedJsons = testRejectedSoundDuration();
  testPackRejectedSoundDuration();
  return { acceptedJson, expectedJson, rejectedJsons };
};

const testNativeToolchainRequirement = (): void => {
  // CI runners are POSIX hosts; isolate PATH so developer installations cannot mask a missing tool.
  if (process.platform === 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-native-probe-'));
  const previous = {
    CI: process.env.CI,
    ASHFOX_REQUIRE_NATIVE: process.env.ASHFOX_REQUIRE_NATIVE,
    PATH: process.env.PATH,
  };
  const writeProbe = (name: string, body: string): string => {
    const file = path.join(root, name);
    fs.writeFileSync(file, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    return file;
  };
  const check = nativeTools;
  try {
    process.env.PATH = root;
    delete process.env.CI;
    delete process.env.ASHFOX_REQUIRE_NATIVE;
    assert.doesNotThrow(check, 'missing toolchains are allowed locally');
    process.env.ASHFOX_REQUIRE_NATIVE = '1';
    assert.throws(check, /CI native wire conformance requires Godot 4/);
    delete process.env.ASHFOX_REQUIRE_NATIVE;
    process.env.CI = '';
    assert.throws(check, /CI native wire conformance requires Godot 4/);
    process.env.CI = 'true';
    assert.throws(check, /CI native wire conformance requires Godot 4/);
    writeProbe('godot4', 'echo "3.5.3.stable"');
    assert.throws(check, /CI native wire conformance requires Godot 4/);
    writeProbe('godot4', 'echo "4.5.1.stable.official"');
    assert.throws(check, /CI native wire conformance requires \.NET SDK/);
    writeProbe('dotnet', 'echo ""');
    assert.throws(check, /CI native wire conformance requires \.NET SDK/);
    writeProbe('dotnet', 'echo "5.0.408"');
    assert.throws(check, /CI native wire conformance requires \.NET SDK/);

    // Native harness failure propagation: non-zero exit, Godot log errors, missing marker, wrong wire result.
    const failExit = writeProbe('fail_exit', 'echo "boom" >&2; exit 2');
    assert.throws(() => nativeFixtureCommand(failExit, [], root, 'OK'), /boom/);
    const failLog = writeProbe('fail_log', 'echo "SCRIPT ERROR: bad call"; echo "OK"');
    assert.throws(() => nativeFixtureCommand(failLog, [], root, 'OK'), /SCRIPT ERROR/);
    const failMarker = writeProbe('fail_marker', 'echo "ran without marker"');
    assert.throws(() => nativeFixtureCommand(failMarker, [], root, 'EXPECTED_MARKER'));
    const okMarker = writeProbe('ok_marker', 'echo "EXPECTED_MARKER"');
    assert.doesNotThrow(() => nativeFixtureCommand(okMarker, [], root, 'EXPECTED_MARKER'));
    const expectedDiag = writeProbe(
      'expected_diag',
      'echo "USER ERROR: BAT sidecar a.bat.json received schema version 1, supported version 2. Re-export the model." >&2; echo "   at: _valid_bat_version (res://ashfox_runtime.gd:12)" >&2; echo "EXPECTED_MARKER"',
    );
    assert.doesNotThrow(() =>
      nativeFixtureCommand(expectedDiag, [], root, 'EXPECTED_MARKER', [
        /(?:USER )?ERROR: BAT sidecar a\.bat\.json received schema version 1, supported version 2\. Re-export the model\./,
      ]),
    );
    assert.throws(
      () =>
        nativeFixtureCommand(okMarker, [], root, 'EXPECTED_MARKER', [
          /ERROR: BAT sidecar a\.bat\.json/,
        ]),
      /missing expected diagnostic/,
    );
    const mixedDiag = writeProbe(
      'mixed_diag',
      'echo "USER ERROR: BAT sidecar a.bat.json received schema version 1, supported version 2. Re-export the model." >&2; echo "ERROR: unexpected import failure" >&2; echo "EXPECTED_MARKER"',
    );
    assert.throws(
      () =>
        nativeFixtureCommand(mixedDiag, [], root, 'EXPECTED_MARKER', [
          /(?:USER )?ERROR: BAT sidecar a\.bat\.json received schema version 1, supported version 2\. Re-export the model\./,
        ]),
      /unexpected import failure/,
    );
    const badWire = writeProbe('bad_wire', 'echo "ASHFOX_WIRE_RESULT:[null,null]"');
    assert.throws(() =>
      checkNativeWire(
        { command: badWire, framework: undefined },
        '',
        '',
        [{ label: 'bad', json: '{}', diagnostic: /expected error/ }],
        [],
        {
          gdMutant: '',
          csMutant: '',
          unsafe: { label: 'unsafe', json: '{}' },
          sound: { acceptedJson: '{}', expectedJson: '{}', rejectedJsons: [] },
        },
      ),
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const roundAwayFromZero = (value: number): number => Math.sign(value) * Math.round(Math.abs(value));

const parseGodotDecimal = (token: string): number => {
  const [mantissa, expPart] = token.toLowerCase().split('e');
  const dot = mantissa!.indexOf('.');
  const digits = dot < 0 ? mantissa! : mantissa!.slice(0, dot) + mantissa!.slice(dot + 1);
  const decPt = dot < 0 ? digits.length : dot;
  // Mirrors Godot core/string/ustring.cpp built_in_strtod: caps mantissa at 18 digits (including leading zeros).
  const kept = digits.slice(0, 18);
  const exp = decPt - kept.length + (expPart ? Number(expPart) : 0);
  return Number(`${kept}e${exp}`);
};

const testNativeSoundDurationNormalization = (
  gd: string,
  cs: string,
  sound: SoundDurationVectors,
): void => {
  assert.ok(gd.includes('if roundf(float(raw["durationSeconds"]) * rate) != float(frames):'));
  assert.ok(gd.includes('variant["durationSeconds"] = float(variant["frames"]) / rate'));
  assert.ok(
    cs.includes(
      'if (Math.Round((double)d["durationSeconds"] * rate, MidpointRounding.AwayFromZero) != frames)',
    ),
  );
  assert.ok(
    cs.includes(
      'internal static double SoundDurationSeconds(double frames) => frames / GameLimits["soundSampleRate"];',
    ),
  );

  const godotSound = godotSoundVectors(sound);
  assert.deepEqual(JSON.parse(godotSound.acceptedJson), JSON.parse(sound.acceptedJson));
  assert.ok(godotSound.acceptedJson.includes((0.5 / RATE).toExponential()));
  assert.ok(godotSound.acceptedJson.includes(JSON.stringify(1 / RATE)));
  assert.ok(godotSound.acceptedJson.includes(JSON.stringify(2399 / RATE)));

  // Fixed-point 1/48000 and 2399/48000 lose trailing digits in Godot's 18-digit decimal parser,
  // yet still round to the authoritative frame count and normalize back to exact frames / 48000.
  for (const frames of [1, 2399]) {
    const parsed = parseGodotDecimal(JSON.stringify(frames / RATE));
    assert.notEqual(parsed, frames / RATE);
    assert.equal(roundAwayFromZero(parsed * RATE), frames);
  }
  assert.equal(parseGodotDecimal((0.5 / RATE).toExponential()), 0.5 / RATE);
  assert.equal(roundAwayFromZero(parseGodotDecimal((0.5 / RATE).toExponential()) * RATE), 1);

  type VariantRow = { readonly frames: number; readonly durationSeconds: number };
  const extractDurationTokens = (json: string): readonly string[] =>
    Array.from(json.matchAll(/"durationSeconds":([^,}\]]+)/g), (m) => m[1]!);
  const accDoc = JSON.parse(godotSound.acceptedJson) as {
    assets: [{ variants: VariantRow[] }];
  };
  const expDoc = JSON.parse(godotSound.expectedJson) as {
    assets: [{ variants: VariantRow[] }];
  };
  const accTokens = extractDurationTokens(godotSound.acceptedJson);
  assert.equal(accTokens.length, accDoc.assets[0].variants.length);
  accDoc.assets[0].variants.forEach((variant, i) => {
    const parsed = parseGodotDecimal(accTokens[i]!);
    assert.equal(roundAwayFromZero(parsed * RATE), variant.frames, `accepted variant ${i}`);
    assert.equal(variant.frames / RATE, expDoc.assets[0].variants[i]!.durationSeconds);
  });
  for (const badJson of godotSound.rejectedJsons) {
    const badDoc = JSON.parse(badJson) as { assets: [{ variants: VariantRow[] }] };
    const tokens = extractDurationTokens(badJson);
    assert.equal(
      roundAwayFromZero(parseGodotDecimal(tokens[0]!) * RATE),
      badDoc.assets[0].variants[0]!.frames,
    );
    assert.notEqual(
      roundAwayFromZero(parseGodotDecimal(tokens[1]!) * RATE),
      badDoc.assets[0].variants[1]!.frames,
    );
  }
};

const testManifestParity = async (): Promise<void> => {
  const gd = buildGodotWire();
  const cs = buildUnityWire();
  const sound = await testSoundDuration();
  testNativeSoundDurationNormalization(gd, cs, sound);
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
  const cases = [...manifestCases(), ...(await compiledManifests())];
  for (const entry of cases) {
    checkManifest(entry);
    await checkThreeManifest(entry);
  }
  // Prove that the native harness observes the actual predicate, not a duplicate spec implementation.
  const unsafe = cases.find((c) => c.label === 'structure unsafe dimension')!;
  const gdMutant = gd.replace(' and float(v) <= float(9007199254740991)', '');
  const csMutant = cs.replace(' && d <= 9007199254740991d', '');
  assert.notEqual(gdMutant, gd);
  assert.notEqual(csMutant, cs);
  const tools = nativeTools();
  checkNativeWire(tools, gd, cs, cases, ambienceManifestCases, {
    gdMutant,
    csMutant,
    unsafe,
    sound,
  });
  checkNativeWetBinding(tools);
};

testManifestRoundtrip();
testSpriteAtlas();
testNativeToolchainRequirement();
const pending = Promise.all([testThreeRejectsBeforeLoading(), testManifestParity()]);
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
