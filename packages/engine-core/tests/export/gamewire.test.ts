import assert from 'node:assert/strict';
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
  type SoundDurationVectors,
} from '../support/nativewire/native';
import { ambienceManifestCases } from '../support/worldcases';
import { GAME_WIRE_LIMITS } from '../../../../packages/library/sdk/spec/gameManifest';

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

const testManifestParity = async (): Promise<void> => {
  const gd = buildGodotWire();
  const cs = buildUnityWire();
  const sound = await testSoundDuration();
  const godot = generateRuntimeSdk('godot').find(
    (f) => f.fileName === 'ashfox_runtime.gd',
  )!.content;
  const unity = generateRuntimeSdk('unity').find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  assert.ok(godot.includes(gd));
  assert.ok(unity.includes(cs));
  const cases = [...manifestCases(), ...(await compiledManifests())];
  for (const entry of cases) await checkManifestCase(entry);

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
  await checkNativeWetBinding(tools);
};

registerTest(Promise.all([testThreeRejectsBeforeLoading(), testManifestParity()]));
