import { gameWireFixture } from '../../../sdk/tests/support/gamewire';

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
  clips: [{ name: 'idle', clipId: 'i', durationSeconds: 1 }],
  colliders: {
    profile: 'creature',
    aabb: { min: [-0.5, 0, -0.5], max: [0.5, 1.8, 0.5] },
    colliders: [
      {
        shape: 'convex',
        bone: 'head',
        vertices: [
          [0, 0, 0],
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
      },
      {
        shape: 'box',
        bone: 'root',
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
    schemaVersion: 2,
    texelsPerBone: 3,
    width: 12,
    height: 8,
    fps: 30,
    format: 'rgba16f',
    normalScale: [1, 1, 1],
    clips: {
      idle: { id: 0, clipId: 'i', startRow: 0, frameCount: 8, durationSeconds: 0.25, loop: 'loop' },
    },
  },
};

const half = { ...MODEL.crowd.clips.idle, frameCount: 4 };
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

export const VALID: Doc = {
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
      markStartSeconds: 0,
      durationSeconds: 1,
    },
    {
      id: 'world.vale',
      kind: 'world',
      files: [fileRec('worlds/vale/current.json')],
      meta: 'worlds/vale/current.json',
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
const crowdWith = (patch: Doc): Doc => withAsset(1, { crowd: { ...MODEL.crowd, ...patch } });
const crowdClipWith = (patch: Doc, crowdPatch: Doc = {}): Doc =>
  crowdWith({ ...crowdPatch, clips: { idle: { ...MODEL.crowd.clips.idle, ...patch } } });
const loopPlay = (endFrame = 24000, startFrame = 0): Doc => ({
  kind: 'loop',
  startFrame,
  endFrame,
});
const soundFrames = (frames: number, loop = false): Doc =>
  withSoundVariant(
    {
      frames,
      durationSeconds: frames / 48000,
      playback: loop ? loopPlay(frames) : { kind: 'oneshot' },
      stream: loop || frames >= 288000,
    },
    { files: [fileRec('audio/ping.wav', 44 + frames * 2)] },
  );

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
    soundFrames(2399, true),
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
    withSoundVariant({ playback: loopPlay(12000), stream: true }),
    /endFrame must equal variant frames/,
  ],
  [
    'sound loop stream flag mismatch',
    withSoundVariant({ playback: loopPlay(), stream: false }),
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

const head = MODEL.colliders.hitzones[0]!;
const zonesWith = (...hitzones: Doc[]) =>
  withAsset(1, { colliders: { ...MODEL.colliders, hitzones } });

const nestedKindCases = (): readonly (readonly [string, Doc, RegExp])[] => [
  ...nestedSoundCases(),
  ['sphere radius', zonesWith({ ...head, radius: undefined }), /hitzones\[0\]/],
  ['capsule height', zonesWith({ ...head, shape: 'capsule' }), /hitzones\[0\]/],
  [
    'box axis',
    zonesWith({ ...head, shape: 'box', radius: undefined, size: [1, 0, 1] }),
    /hitzones\[0\]/,
  ],
  ['duplicate zone', zonesWith(head, head), /hitzones\[1\]/],
  [
    'model clip negative duration',
    withAsset(1, { clips: [{ name: 'idle', clipId: 'i', durationSeconds: -0.1 }] }),
    /durationSeconds is not a valid nonneg/,
  ],
  [
    'model collider unknown shape',
    withAsset(1, {
      colliders: { ...(MODEL.colliders as Doc), colliders: [{ shape: 'mesh' }] },
    }),
    /shape must be 'convex' or 'box'/,
  ],
  [
    'model rig duplicate slot',
    withAsset(1, { rig: { contract: 'humanoid', slots: ['head', 'head'] } }),
    /duplicates slot 'head'/,
  ],
  ['model crowd width mismatch', crowdWith({ width: 10 }), /width must equal boneCount \* 3/],
  ['model crowd fps above max', crowdWith({ fps: 121 }), /fps must be <= 120/],
  [
    'model crowd negative normalScale',
    crowdWith({ normalScale: [1, -0.5, 1] }),
    /normalScale entries must be non-negative/,
  ],
  ['sprite invalid filter', withAsset(0, { filter: 'trilinear' }), /filter is not a valid enum/],
  [
    'sprite nineSlice exceeds width',
    withAsset(0, { nineSlice: { left: 8, right: 8, top: 2, bottom: 2 } }),
    /nineSlice margins exceed sprite dimensions/,
  ],
  [
    'structure inverted bounds',
    withAsset(2, { colliders: { ...MODEL.colliders, aabb: { min: [1, 1, 1], max: [0, 1, 1] } } }),
    /invalid bounds/,
  ],
  [
    'structure with rig geometry',
    withAsset(2, { colliders: MODEL.colliders }),
    /structure root solids/,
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

const envelopeCases = (): readonly (readonly [string, unknown, RegExp])[] => [
  ['null', null, /manifest must be an object/],
  ['format', withField('format', 'ashfox-assets'), /manifest\.format is not a valid const/],
  ['no format', without('format'), /missing required field 'format'/],
  ['version', withField('version', 2), /manifest\.version is not a valid const/],
  ['string version', withField('version', '1'), /manifest\.version/],
  ['unknown top-level key', withField('baseUrl', '/cdn/'), /unknown field 'baseUrl'/],
  ['empty assets', withField('assets', []), /manifest\.assets must be non-empty/],
  ['no assets', without('assets'), /missing required field 'assets'/],
  ['shared', withField('sharedTextures', []), /sharedTextures must be a non-empty list/],
  ['atlas', withField('spriteAtlas', { image: FILE }), /spriteAtlas is missing.*'manifest'/],
  [
    'atlas file record',
    withField('spriteAtlas', { image: FILE, manifest: { path: 'a.json' } }),
    /spriteAtlas\.manifest is missing required field 'sha256'/,
  ],
  ['kind', withAsset(0, { kind: 'mesh' }), /assets\[0\]\.kind is not a known asset kind/],
  ['non-object', withField('assets', [42]), /assets\[0\]\.kind is not a known asset kind/],
  ['asset key', withAsset(1, { path: 'models/hero.glb' }), /assets\[1\] has unknown field 'path'/],
  ['dead hooks', withAsset(4, { hooks: {} }), /assets\[4\] has unknown field 'hooks'/],
  ['coordinate system', withAsset(1, { coordinateSystem: 'y-up' }), /coordinateSystem/],
  ['zero width', withAsset(0, { width: 0 }), /assets\[0\]\.width is not a valid count/],
  ['duplicate', withField('assets', [...assets(), assets()[0]]), /duplicates asset id 'ui\.panel'/],
  ['no files', withAsset(0, { files: [] }), /assets\[0\]\.files must be a non-empty list/],
  ['missing SHA', withAsset(0, { files: [{ path: 'a.png' }] }), /missing required field 'sha256'/],
  ...(
    [
      ['negative length', { byteLength: -1 }, /files\[0\]\.byteLength is not a valid index/],
      ['fractional length', { byteLength: 1.5 }, /files\[0\]\.byteLength is not a valid index/],
      ['empty path', { path: '' }, /files\[0\]\.path is not a valid text/],
      ['unknown file key', { mime: 'image/png' }, /files\[0\] has unknown field 'mime'/],
    ] as const
  ).map(
    ([label, patch, pattern]) =>
      [label, withAsset(0, { files: [{ ...FILE, ...patch }] }), pattern] as const,
  ),
];

const MAX = Number.MAX_SAFE_INTEGER;

const boundaryFailures = (): readonly (readonly [string, Doc, RegExp])[] => [
  [
    'structure unsafe dimension',
    withAsset(2, { size: [MAX + 1, 6, 4] }),
    /size must be a 3-tuple of positive integers/,
  ],
  [
    'structure fractional dimension',
    withAsset(2, { size: [1.5, 6, 4] }),
    /size must be a 3-tuple of positive integers/,
  ],
  ['legacy panel ring', crowdWith({ schemaVersion: 1 }), /schemaVersion/],
  ['unknown panel layout', crowdWith({ schemaVersion: 3 }), /schemaVersion/],
  ['crowd zero frames', crowdClipWith({ frameCount: 0 }), /frameCount is not a valid count/],
  ['crowd unsafe count', crowdWith({ height: MAX + 1 }), /height is not a valid count/],
  [
    'crowd clip unsafe index',
    crowdClipWith({ startRow: MAX + 1 }),
    /startRow is not a valid index/,
  ],
  [
    'crowd clip unsafe count',
    crowdClipWith({ frameCount: MAX + 1 }),
    /frameCount is not a valid count/,
  ],
  [
    'crowd clip exceeds height by one row',
    crowdClipWith({ startRow: 1 }),
    /assets\[1\]\.crowd\.clips\.idle exceeds BAT texture height 8/,
  ],
  [
    'crowd clip frameCount exceeds height',
    crowdClipWith({ frameCount: 9 }),
    /assets\[1\]\.crowd\.clips\.idle exceeds BAT texture height 8/,
  ],
  [
    'crowd clip max safe one-row overrun',
    crowdClipWith({ startRow: 1, frameCount: MAX }, { height: MAX }),
    /assets\[1\]\.crowd\.clips\.idle exceeds BAT texture height 9007199254740991/,
  ],
  [
    'crowd multi-clip second clip overrun',
    crowdWith({
      clips: {
        idle: half,
        walk: { ...half, id: 1, clipId: 'clip1', startRow: 5 },
      },
    }),
    /assets\[1\]\.crowd\.clips\.walk exceeds BAT texture height 8/,
  ],
  [
    'crowd clip field error before bounds',
    crowdClipWith({ startRow: 1, durationSeconds: -1 }),
    /assets\[1\]\.crowd\.clips\.idle\.durationSeconds is not a valid nonneg/,
  ],
  [
    'file unsafe index',
    withAsset(0, { files: [fileRec('sprites/ui/panel.png', MAX + 1)] }),
    /byteLength is not a valid index/,
  ],
  ['sound unsafe frames', withSoundVariant({ frames: MAX + 1 }), /frames is not a valid count/],
  [
    'sound noncanonical sample rate',
    withSoundVariant({ sampleRate: 44100 }),
    /sampleRate is not a valid const/,
  ],
  [
    'sound long oneshot not streamed',
    withSoundVariant({ frames: 288000, durationSeconds: 6, stream: false }),
    /stream does not match playback\/duration streaming policy/,
  ],
  [
    'sound override in Ogg pack',
    withSoundVariant({ codec: 'ogg', playback: loopPlay(), stream: true }, { codec: 'ogg' }),
    /codec override is only valid for streamed variants in wav packs/,
  ],
  ['sound WAV override', withSoundVariant({ codec: 'wav' }), /codec is not a valid const/],
  [
    'sound loop nonzero start',
    withSoundVariant({ playback: loopPlay(24000, 1), stream: true }),
    /startFrame is not a valid const/,
  ],
  [
    'sound oneshot loop field',
    withSoundVariant({ playback: { kind: 'oneshot', endFrame: 24000 } }),
    /unknown field 'endFrame'/,
  ],
  ...['durationSeconds', 'sampleRate', 'channels', 'frames', 'playback', 'stream'].map(
    (field) =>
      [
        `missing sound ${field}`,
        withSoundVariant({ [field]: undefined }),
        new RegExp(`missing required field '${field}'`),
      ] as const,
  ),
];

export interface ManifestCase {
  readonly label: string;
  readonly json: string;
  readonly diagnostic?: RegExp;
  readonly read?: (path: string) => Uint8Array;
}

/** Every engine consumes the same serialized documents and expected outcome. */
export const manifestCases = (): readonly ManifestCase[] => [
  { label: 'all nested payloads', json: JSON.stringify(VALID) },
  {
    label: 'structure max safe dimension exponent',
    json: JSON.stringify(withAsset(2, { size: [MAX, 6, 4] })).replace(
      String(MAX),
      '9.007199254740991e15',
    ),
  },
  {
    label: 'structure unsafe dimension exponent',
    json: JSON.stringify(withAsset(2, { size: [MAX + 1, 6, 4] })).replace(
      String(MAX + 1),
      '9.007199254740992e15',
    ),
    diagnostic: /size must be a 3-tuple of positive integers/,
  },
  ...(
    [
      ['structure max safe dimension', withAsset(2, { size: [MAX, 6, 4] })],
      ['crowd last row', crowdClipWith({ startRow: 7, frameCount: 1 })],
      ['crowd max safe count', crowdWith({ height: MAX })],
      ['crowd clip max safe index', crowdClipWith({ id: MAX })],
      ['crowd clip max safe count', crowdClipWith({ frameCount: MAX }, { height: MAX })],
      [
        'crowd multi-clip exact fit',
        crowdWith({
          clips: {
            idle: half,
            walk: { ...half, id: 1, clipId: 'clip1', startRow: 4 },
          },
        }),
      ],
      ['file max safe index', withAsset(0, { files: [fileRec('sprites/ui/panel.png', MAX)] })],
      ['sound loop minimum', soundFrames(2400, true)],
      ...[1, 2399, 2400, 287999, 288000, 1440000].map(
        (frames) => [`sound oneshot ${frames} frames`, soundFrames(frames)] as const,
      ),
    ] as const
  ).map(([label, doc]) => ({ label, json: JSON.stringify(doc) })),
  ...[...envelopeCases(), ...nestedKindCases(), ...boundaryFailures()].map(
    ([label, doc, diagnostic]) => ({ label, json: JSON.stringify(doc), diagnostic }),
  ),
];
