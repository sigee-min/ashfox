import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import {
  GAME_ASSETS_WIRE,
  GAME_ASSET_WIRES,
  GAME_FILE_WIRE,
  GAME_SPRITE_ATLAS_WIRE,
  readGameAssetsManifest,
  readSpriteAtlas,
} from '../../src/sdk/gameManifest';
import { createAshfoxRuntime } from '../../../../library/sdk/three/adapters/v185';
import { gameWireFixture } from '../support/gamewire';

// #300 A3 + A5: one fail-closed `assets.json` and `sprites/atlas.json` wire schema shared by the
// game-pack writer and reader and every engine SDK.
type Doc = Record<string, unknown>;
const FILE = { path: 'sprites/atlas.png', sha256: '0'.repeat(64), byteLength: 4 };
const SPRITE = {
  id: 'ui.panel',
  kind: 'sprite',
  image: 'sprites/ui/panel.png',
  width: 16,
  height: 16,
  pixelsPerUnit: 16,
  filter: 'nearest',
};
const VALID: Doc = {
  ...gameWireFixture([
    SPRITE,
    { id: 'hero', kind: 'model', model: 'models/hero.glb' },
    { id: 'fx.spark', kind: 'vfx', model: 'fx/spark.glb', loop: 'once', durationSeconds: 1 },
    { id: 'world.vale', kind: 'world', meta: 'worlds/vale.world.json' },
    { id: 'sfx.ping', kind: 'sound', codec: 'wav', variants: [] },
  ]),
  sharedTextures: [{ ...FILE, path: 'textures/shared.png' }],
  spriteAtlas: { image: FILE, manifest: { ...FILE, path: 'sprites/atlas.json' } },
};

const clone = (): Doc => structuredClone(VALID);
const withField = (key: string, value: unknown): Doc => ({ ...clone(), [key]: value });
const without = (key: string): Doc => {
  const doc = clone();
  delete doc[key];
  return doc;
};
const assets = (): Doc[] => clone().assets as Doc[];
const withAsset = (index: number, patch: Doc): Doc => {
  const list = assets();
  list[index] = { ...list[index], ...patch };
  return withField('assets', list);
};
const rejects = (doc: unknown, pattern: RegExp, label: string): void => {
  assert.throws(() => readGameAssetsManifest(doc), pattern, label);
};

const testManifestRoundtrip = (): void => {
  const wire = JSON.parse(JSON.stringify(VALID)) as unknown;
  const manifest = readGameAssetsManifest(wire);
  assert.equal(manifest, wire, 'the reader returns the validated document itself');
  assert.deepEqual(
    manifest.assets.map((asset) => asset.kind),
    ['sprite', 'model', 'vfx', 'world', 'sound'],
  );
  assert.equal(manifest.spriteAtlas?.manifest.path, 'sprites/atlas.json');
  const custom = (message: string): never => {
    throw new Error(`custom: ${message}`);
  };
  assert.throws(() => readGameAssetsManifest(null, custom), /^Error: custom: manifest must/);
};

const testEnvelopeRejections = (): void => {
  rejects(null, /Game asset manifest: manifest must be an object/, 'null');
  rejects(withField('format', 'ashfox-assets'), /manifest\.format is not a valid const/, 'format');
  rejects(without('format'), /missing required field 'format'/, 'no format');
  rejects(withField('version', 2), /manifest\.version is not a valid const/, 'version');
  rejects(withField('version', '1'), /manifest\.version/, 'string version');
  rejects(withField('baseUrl', '/cdn/'), /unknown field 'baseUrl'/, 'unknown top-level key');
  rejects(withField('assets', []), /manifest\.assets must be non-empty/, 'empty assets');
  rejects(without('assets'), /missing required field 'assets'/, 'no assets');
  rejects(withField('sharedTextures', []), /sharedTextures must be a non-empty list/, 'shared');
  rejects(withField('spriteAtlas', { image: FILE }), /spriteAtlas is missing.*'manifest'/, 'atlas');
  rejects(
    withField('spriteAtlas', { image: FILE, manifest: { path: 'a.json' } }),
    /spriteAtlas\.manifest is missing required field 'sha256'/,
    'atlas file record',
  );
};

const testAssetRejections = (): void => {
  rejects(withAsset(0, { kind: 'mesh' }), /assets\[0\]\.kind is not a known asset kind/, 'kind');
  rejects(withField('assets', [42]), /assets\[0\]\.kind is not a known asset kind/, 'non-object');
  rejects(withAsset(1, { path: 'models/hero.glb' }), /assets\[1\] has unknown field 'path'/, 'key');
  rejects(withAsset(3, { hooks: {} }), /assets\[3\] has unknown field 'hooks'/, 'dead hooks');
  rejects(withAsset(1, { coordinateSystem: 'y-up' }), /coordinateSystem/, 'coordinate system');
  rejects(withAsset(0, { width: 0 }), /assets\[0\]\.width is not a valid count/, 'zero width');
  const list = assets();
  rejects(withField('assets', [...list, list[0]]), /duplicates asset id 'ui\.panel'/, 'duplicate');
};

const testFileRecordRejections = (): void => {
  rejects(withAsset(0, { files: [] }), /assets\[0\]\.files must be a non-empty list/, 'no files');
  const bad = (record: Doc, pattern: RegExp, label: string): void =>
    rejects(withAsset(0, { files: [{ ...FILE, ...record }] }), pattern, label);
  bad({ byteLength: -1 }, /files\[0\]\.byteLength is not a valid index/, 'negative length');
  bad({ byteLength: 1.5 }, /files\[0\]\.byteLength is not a valid index/, 'fractional length');
  bad({ path: '' }, /files\[0\]\.path is not a valid text/, 'empty path');
  bad({ mime: 'image/png' }, /files\[0\] has unknown field 'mime'/, 'unknown file key');
  rejects(withAsset(0, { files: [{ path: 'a.png' }] }), /missing required field 'sha256'/, 'sha');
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
  const manifest = gameWireFixture([SPRITE], { spriteAtlas: VALID.spriteAtlas });
  for (const [label, bad, pattern] of BAD_ATLASES) {
    const runtime = createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifest: manifest as never,
      textureLoader,
      fetchFn: (async () => new Response(JSON.stringify(bad))) as typeof fetch,
    });
    await assert.rejects(runtime.loadSpriteAtlas(), pattern, label);
    runtime.dispose();
  }
  const broken = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: { ...manifest, version: 2 } as never,
    textureLoader,
  });
  await assert.rejects(broken.loadSprite('ui.panel'), /manifest\.version is not a valid const/);
  broken.dispose();
  assert.equal(textureLoads, 0, 'no texture is loaded for a rejected manifest or atlas');
};

const wireKeys = (): readonly string[] => [
  ...Object.keys(GAME_ASSETS_WIRE),
  ...Object.keys(GAME_FILE_WIRE),
  ...Object.keys(GAME_SPRITE_ATLAS_WIRE),
  ...Object.values(GAME_ASSET_WIRES).flatMap((table) => Object.keys(table)),
];

const testSdkProjections = (): void => {
  const three = generateRuntimeSdk('three')[0]!.content;
  assert.match(three, /export const readGameAssetsManifest = /);
  assert.match(three, /export const readSpriteAtlas = /);
  const godot = generateRuntimeSdk('godot').find((f) => f.fileName === 'ashfox_runtime.gd')!;
  const unity = generateRuntimeSdk('unity').find((f) => f.fileName === 'AshfoxRuntime.cs')!;
  assert.match(godot.content, /class AshfoxGameWire:/);
  assert.match(godot.content, /AshfoxGameWire\.manifest_error\(parsed\)/);
  assert.match(
    godot.content,
    /const GAME_MANIFEST := \{"format":\["const",true,"ashfox-game-assets"\]/,
  );
  assert.match(godot.content, /const GAME_ASSETS := \{"model":\{/);
  assert.match(unity.content, /public static class AshfoxGameWire/);
  assert.match(unity.content, /AshfoxGameWire\.ManifestError\(json\)/);
  assert.match(unity.content, /\("format", "const", true, "ashfox-game-assets"\)/);
  assert.match(unity.content, /GameAssets = new Dictionary<string, /);
  for (const content of [godot.content, unity.content]) {
    assert.doesNotMatch(content, /@ashfox:game-wire-rules/, 'markers consumed');
    for (const kind of Object.keys(GAME_ASSET_WIRES)) {
      assert.ok(content.includes(`"${kind}"`), `projects kind ${kind}`);
    }
    for (const key of wireKeys()) assert.ok(content.includes(`"${key}"`), `projects ${key}`);
  }
};

testManifestRoundtrip();
testEnvelopeRejections();
testAssetRejections();
testFileRecordRejections();
testSpriteAtlas();
testSdkProjections();
const pending = testThreeRejectsBeforeLoading().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
