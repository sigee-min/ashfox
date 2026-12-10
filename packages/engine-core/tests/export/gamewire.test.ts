import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import { buildGodotWire } from '../../src/sdk/godot/worldWire';
import { buildUnityWire } from '../../src/sdk/unity/worldWire';
import { readGameAssetsManifest, readSpriteAtlas } from '../../src/sdk/gameManifest';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';
import { createAshfoxRuntime } from '../../../../library/sdk/three/adapters/v185';
import { VALID, manifestCases, type ManifestCase } from '../support/gamecases';
import { godotValidator } from '../support/nativewire/godot';
import { unityValidator } from '../support/nativewire/csharp';
import { compiledManifests } from '../support/compiledwire';
import { checkNativeWire } from '../support/nativewire/native';
import type { AshfoxSoundVariant } from '../../../../library/sdk/three/core/types';
import type { GameSoundVariant } from '../../../../library/sdk/spec/gameManifest';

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
  ['nine-slice', frameWith({ nineSlice: { left: 1 } }), /nineSlice is missing required/],
];

const testSpriteAtlas = (): void => {
  const doc = readSpriteAtlas(JSON.parse(JSON.stringify(ATLAS)) as unknown);
  assert.deepEqual(doc.sprites['ui.panel']?.uv, [0, 0, 0.5, 0.5]);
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

const testManifestParity = async (): Promise<void> => {
  const gd = buildGodotWire('v4');
  const cs = buildUnityWire('v6');
  // The standalone wire sections are the exact bytes compiled into the SDK runtime.
  const godot = generateRuntimeSdk('godot').find(
    (f) => f.fileName === 'ashfox_runtime.gd',
  )!.content;
  const unity = generateRuntimeSdk('unity').find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  assert.ok(godot.includes(gd));
  assert.ok(unity.includes(cs));
  assert.match(godot, /AshfoxGameWire\.manifest_error\(parsed\)/);
  assert.match(unity, /AshfoxGameWire\.ManifestError\(json\)/);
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
  const gdMutant = gd.replace(' and float(v) <= 9007199254740991.0', '');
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
  checkNativeWire(gd, cs, cases);
};

testManifestRoundtrip();
testSpriteAtlas();
const pending = Promise.all([testThreeRejectsBeforeLoading(), testManifestParity()]);
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
