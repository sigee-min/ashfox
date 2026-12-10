import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import {
  GAME_ASSETS_WIRE,
  GAME_ASSET_WIRES,
  GAME_FILE_WIRE,
  GAME_NESTED_WIRES,
  GAME_SPRITE_ATLAS_WIRE,
  readGameAssetsManifest,
  readSpriteAtlas,
} from '../../src/sdk/gameManifest';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';
import { createAshfoxRuntime } from '../../../../library/sdk/three/adapters/v185';
import { gameWireFixture } from '../support/gamewire';

// #300 A3 + A5 & #759: one fail-closed `assets.json` wire + nested semantic schema shared by
// the game-pack writer/reader and every engine SDK (Three.js, Godot, Unity).
type Doc = Record<string, unknown>;
const SHA = '0'.repeat(64);
const fileRec = (path: string, byteLength = 4): Doc => ({ path, sha256: SHA, byteLength });
const FILE = fileRec('sprites/atlas.png');

const SPRITE = {
  id: 'ui.panel',
  kind: 'sprite',
  files: [fileRec('sprites/ui/panel.png')],
  image: 'sprites/ui/panel.png',
  width: 16,
  height: 16,
  pixelsPerUnit: 16,
  filter: 'nearest',
  nineSlice: { left: 2, right: 2, top: 2, bottom: 2 },
};

const MODEL = {
  id: 'hero',
  kind: 'model',
  files: [
    fileRec('models/hero.glb'),
    fileRec('models/hero.bat.bin'),
    fileRec('models/hero.bat.json'),
  ],
  model: 'models/hero.glb',
  clips: [{ name: 'idle', durationSeconds: 1 }],
  colliders: {
    profile: 'creature',
    aabb: { min: [-0.5, 0, -0.5], max: [0.5, 1.8, 0.5] },
    colliders: [
      { shape: 'capsule', axis: 'y', center: [0, 0.9, 0], radius: 0.4, height: 1.8 },
      {
        shape: 'box',
        center: [0, 0.5, 0],
        size: [1, 1, 1],
        min: [-0.5, 0, -0.5],
        max: [0.5, 1, 0.5],
      },
    ],
    hitzones: [
      {
        id: 'head',
        bone: 'head',
        shape: 'sphere',
        multiplier: 2,
        tag: 'crit',
        center: [0, 1.6, 0],
        localCenter: [0, 0.1, 0],
        radius: 0.25,
      },
    ],
  },
  damageState: { state: 'intact', baseId: 'hero' },
  rig: { contract: 'humanoid', slots: ['head', 'chest'] },
  armor: { rig: 'humanoid', slot: 'head', clearanceU: 0.5, setId: 'iron' },
  crowd: {
    texture: 'models/hero.bat.bin',
    meta: 'models/hero.bat.json',
    boneCount: 4,
    texelsPerBone: 3,
    width: 12,
    height: 8,
    fps: 30,
    format: 'rgba16f',
    normalScale: [1, 1, 1],
    clips: {
      idle: { id: 0, startRow: 0, frameCount: 8, durationSeconds: 0.25, loop: 'loop' },
    },
  },
};

const STRUCTURE = {
  id: 'keep.gate',
  kind: 'structure',
  files: [fileRec('structures/gate.glb'), fileRec('structures/gate.structure.json')],
  model: 'structures/gate.glb',
  meta: 'structures/gate.structure.json',
  coordinateSystem: 'gltf2',
  unitsPerBlock: 1,
  requiredExtensions: [],
  size: [8, 6, 4],
  zoneCount: 1,
  lightCount: 2,
  interactableCount: 1,
};

const SOUND_VARIANT: Doc = {
  id: 'a',
  file: 'audio/ping.wav',
  durationSeconds: 0.5,
  sampleRate: 48000,
  channels: 1,
  frames: 24000,
  playback: { kind: 'oneshot' },
  stream: false,
};

const SOUND = {
  id: 'sfx.ping',
  kind: 'sound',
  files: [fileRec('audio/ping.wav', 44 + 24000 * 2)],
  codec: 'wav',
  variants: [SOUND_VARIANT],
};

const VALID: Doc = {
  ...gameWireFixture([
    SPRITE,
    MODEL,
    STRUCTURE,
    {
      id: 'fx.spark',
      kind: 'vfx',
      files: [fileRec('fx/spark.glb'), fileRec('fx/spark.vfx.json')],
      model: 'fx/spark.glb',
      vfxSpec: 'fx/spark.vfx.json',
      loop: 'once',
      durationSeconds: 1,
    },
    {
      id: 'world.vale',
      kind: 'world',
      files: [fileRec('worlds/vale.world.json')],
      meta: 'worlds/vale.world.json',
    },
    SOUND,
  ]),
  sharedTextures: [fileRec('textures/shared.png')],
  spriteAtlas: { image: FILE, manifest: fileRec('sprites/atlas.json') },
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
const withSoundVariant = (patch: Doc, assetPatch: Doc = {}): Doc =>
  withAsset(5, { ...assetPatch, variants: [{ ...structuredClone(SOUND_VARIANT), ...patch }] });

const rejects = (doc: unknown, pattern: RegExp, label: string): void => {
  assert.throws(() => readGameAssetsManifest(doc), pattern, label);
};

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
  rejects(withAsset(4, { hooks: {} }), /assets\[4\] has unknown field 'hooks'/, 'dead hooks');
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

const nestedSoundCases = (): readonly (readonly [string, Doc, RegExp])[] => [
  ['empty sound variants', withAsset(5, { variants: [] }), /variants must be a non-empty list/],
  ['bad sound codec', withAsset(5, { codec: 'mp3' }), /codec is not a valid enum/],
  [
    'sound duration/frames mismatch',
    withSoundVariant({ durationSeconds: 0.75 }),
    /durationSeconds must equal frames \/ 48000/,
  ],
  [
    'sound loop below minimum delivered length',
    withSoundVariant({
      frames: 2399,
      durationSeconds: 2399 / 48000,
      playback: { kind: 'loop', startFrame: 0, endFrame: 2399 },
      stream: true,
    }),
    /loop requires at least 2400 delivered frames/,
  ],
  ['sound zero frames', withSoundVariant({ frames: 0 }), /frames is not a valid count/],
  [
    'sound frames above max',
    withSoundVariant({ frames: 1440001, durationSeconds: 1440001 / 48000 }),
    /frames must not exceed 1440000/,
  ],
  ['sound channels invalid', withSoundVariant({ channels: 3 }), /channels is not a valid enum/],
  [
    'sound loop endFrame mismatch',
    withSoundVariant({ playback: { kind: 'loop', startFrame: 0, endFrame: 12000 }, stream: true }),
    /endFrame must equal variant frames/,
  ],
  [
    'sound loop stream flag mismatch',
    withSoundVariant({ playback: { kind: 'loop', startFrame: 0, endFrame: 24000 }, stream: false }),
    /stream does not match playback\/duration streaming policy/,
  ],
  [
    'sound codec override without stream',
    withSoundVariant({ codec: 'ogg' }),
    /codec override is only valid for streamed variants in wav packs/,
  ],
  [
    'duplicate sound variant id',
    withAsset(5, { variants: [structuredClone(SOUND_VARIANT), structuredClone(SOUND_VARIANT)] }),
    /duplicates variant id 'a'/,
  ],
];

const nestedKindCases = (): readonly (readonly [string, Doc, RegExp])[] => [
  ...nestedSoundCases(),
  [
    'model clip negative duration',
    withAsset(1, { clips: [{ name: 'idle', durationSeconds: -0.1 }] }),
    /durationSeconds is not a valid nonneg/,
  ],
  [
    'model collider unknown shape',
    withAsset(1, {
      colliders: { ...(MODEL.colliders as Doc), colliders: [{ shape: 'mesh' }] },
    }),
    /shape must be 'capsule' or 'box'/,
  ],
  [
    'model rig duplicate slot',
    withAsset(1, { rig: { contract: 'humanoid', slots: ['head', 'head'] } }),
    /duplicates slot 'head'/,
  ],
  [
    'model crowd width mismatch',
    withAsset(1, { crowd: { ...(MODEL.crowd as Doc), width: 10 } }),
    /width must equal boneCount \* 3/,
  ],
  [
    'model crowd fps above max',
    withAsset(1, { crowd: { ...(MODEL.crowd as Doc), fps: 121 } }),
    /fps must be <= 120/,
  ],
  [
    'model crowd negative normalScale',
    withAsset(1, { crowd: { ...(MODEL.crowd as Doc), normalScale: [1, -0.5, 1] } }),
    /normalScale entries must be non-negative/,
  ],
  ['sprite invalid filter', withAsset(0, { filter: 'trilinear' }), /filter is not a valid enum/],
  [
    'sprite nineSlice exceeds width',
    withAsset(0, { nineSlice: { left: 8, right: 8, top: 2, bottom: 2 } }),
    /nineSlice margins exceed sprite dimensions/,
  ],
  [
    'structure size wrong length',
    withAsset(2, { size: [4, 4] }),
    /size must be a 3-tuple of positive integers/,
  ],
  [
    'structure size zero dim',
    withAsset(2, { size: [4, 0, 4] }),
    /size must be a 3-tuple of positive integers/,
  ],
  ['vfx invalid loop', withAsset(3, { loop: 'pingpong' }), /loop is not a valid enum/],
];

const testNestedSemanticParity = async (): Promise<void> => {
  for (const [label, bad, pattern] of nestedKindCases()) {
    assert.throws(() => readGameAssetsManifest(bad), pattern, `spec: ${label}`);
    assert.throws(() => readGameAssetManifest(bad), pattern, `pack reader: ${label}`);
    const runtime = createAshfoxRuntime({ scene: new THREE.Scene(), manifest: bad as never });
    await assert.rejects(runtime.loadSprite('ui.panel'), pattern, `three runtime: ${label}`);
    runtime.dispose();
  }
};

const testPlaybackFrameBoundaries = (): void => {
  for (const frames of [1, 2399, 2400]) {
    const doc = withSoundVariant(
      { frames, durationSeconds: frames / 48000 },
      { files: [fileRec('audio/ping.wav', 44 + frames * 2)] },
    );
    assert.equal(readGameAssetsManifest(doc), doc);
    assert.equal(readGameAssetManifest(doc), doc);
  }
  const loop = withSoundVariant(
    {
      frames: 2400,
      durationSeconds: 2400 / 48000,
      playback: { kind: 'loop', startFrame: 0, endFrame: 2400 },
      stream: true,
    },
    { files: [fileRec('audio/ping.wav', 44 + 2400 * 2)] },
  );
  assert.equal(readGameAssetsManifest(loop), loop);
  assert.equal(readGameAssetManifest(loop), loop);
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
  ...Object.values(GAME_NESTED_WIRES).flatMap((table) => Object.keys(table)),
];

const testSdkProjections = (): void => {
  const three = generateRuntimeSdk('three')[0]!.content;
  assert.match(three, /export const readGameAssetsManifest = /);
  assert.match(three, /export const GAME_NESTED_WIRES = /);
  assert.match(three, /export const readSpriteAtlas = /);
  const godot = generateRuntimeSdk('godot').find((f) => f.fileName === 'ashfox_runtime.gd')!;
  const unity = generateRuntimeSdk('unity').find((f) => f.fileName === 'AshfoxRuntime.cs')!;
  assert.match(godot.content, /class AshfoxGameWire:/);
  assert.match(godot.content, /AshfoxGameWire\.manifest_error\(parsed\)/);
  assert.match(godot.content, /const GAME_NESTED := \{"GameModelClip":\{/);
  assert.match(godot.content, /const GAME_LIMITS := \{"soundSampleRate":48000/);
  assert.match(godot.content, /"soundMinLoopFrames":2400/);
  assert.match(godot.content, /static func _sound_variant_error\(/);
  assert.match(unity.content, /public static class AshfoxGameWire/);
  assert.match(unity.content, /AshfoxGameWire\.ManifestError\(json\)/);
  assert.match(unity.content, /GameNested = new Dictionary<string, /);
  assert.match(unity.content, /GameLimits = new Dictionary<string, double>/);
  assert.match(unity.content, /\["soundMinLoopFrames"\] = 2400d/);
  assert.match(unity.content, /private static string SoundVariantError\(/);
  for (const content of [godot.content, unity.content]) {
    assert.doesNotMatch(content, /@ashfox:game-wire-rules/, 'markers consumed');
    for (const kind of Object.keys(GAME_ASSET_WIRES)) {
      assert.ok(content.includes(`"${kind}"`), `projects kind ${kind}`);
    }
    for (const table of Object.keys(GAME_NESTED_WIRES)) {
      assert.ok(content.includes(`"${table}"`), `projects nested table ${table}`);
    }
    for (const key of wireKeys()) assert.ok(content.includes(`"${key}"`), `projects ${key}`);
  }
};

testManifestRoundtrip();
testEnvelopeRejections();
testAssetRejections();
testFileRecordRejections();
testPlaybackFrameBoundaries();
testSpriteAtlas();
testSdkProjections();
const pending = Promise.all([testNestedSemanticParity(), testThreeRejectsBeforeLoading()]).catch(
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
