import { wireOptional, wireRequired, type WireTable } from './wire.ts';
import { BAKED_PLAYBACK_WIRES, MIN_BAKED_LOOP_FRAMES } from './playback.ts';

const GAME_SOUND_STREAM_MIN_SECONDS = 6;
const GAME_SOUND_SAMPLE_RATE = 48000;
const GAME_SOUND_MAX_FRAMES = 1440000;
const GAME_CROWD_MAX_FPS = 120;

/** Canonical numeric bounds shared by Node pack validation and all SDK runtimes. */
export const GAME_WIRE_LIMITS = {
  soundSampleRate: GAME_SOUND_SAMPLE_RATE,
  soundMinLoopFrames: MIN_BAKED_LOOP_FRAMES,
  soundMaxFrames: GAME_SOUND_MAX_FRAMES,
  soundStreamMinSeconds: GAME_SOUND_STREAM_MIN_SECONDS,
  crowdBatVersion: 2,
  crowdMaxFps: GAME_CROWD_MAX_FPS,
} as const;

/** Closed nested record tables projected into every engine SDK validator. */
export const GAME_NESTED_WIRES = {
  GameModelClip: {
    name: wireRequired('text'),
    durationSeconds: wireRequired('nonneg', undefined, { unit: 's' }),
  },
  GameAabb: {
    min: wireRequired('vec3'),
    max: wireRequired('vec3'),
  },
  GameColliderSet: {
    profile: wireRequired('enum', ['creature', 'prop', 'block']),
    aabb: wireRequired('record', undefined, { ref: 'GameAabb' }),
    colliders: wireRequired('list', undefined, {
      discriminant: 'shape',
      variants: { capsule: 'GameColliderCapsule', box: 'GameColliderBox' },
    }),
    hitzones: wireOptional('list', undefined, { items: 'GameHitZone' }),
  },
  GameColliderCapsule: {
    shape: wireRequired('const', 'capsule'),
    axis: wireRequired('const', 'y'),
    center: wireRequired('vec3'),
    radius: wireRequired('positive', undefined, { unit: 'm' }),
    height: wireRequired('positive', undefined, { unit: 'm' }),
  },
  GameColliderBox: {
    shape: wireRequired('const', 'box'),
    center: wireRequired('vec3'),
    size: wireRequired('vec3'),
    min: wireRequired('vec3'),
    max: wireRequired('vec3'),
  },
  GameHitZone: {
    id: wireRequired('text'),
    bone: wireRequired('text'),
    shape: wireRequired('enum', ['box', 'capsule', 'sphere']),
    multiplier: wireRequired('positive'),
    tag: wireRequired('text'),
    center: wireRequired('vec3'),
    localCenter: wireRequired('vec3'),
    size: wireOptional('vec3'),
    min: wireOptional('vec3'),
    max: wireOptional('vec3'),
    radius: wireOptional('positive', undefined, { unit: 'm' }),
    height: wireOptional('positive', undefined, { unit: 'm' }),
  },
  GameDamageState: {
    state: wireRequired('enum', ['intact', 'damaged', 'destroyed']),
    baseId: wireOptional('text'),
    breakVfx: wireOptional('text'),
    breakSound: wireOptional('text'),
    variants: wireOptional('record'),
  },
  GameRig: {
    contract: wireRequired('text'),
    slots: wireRequired('texts'),
  },
  GameArmor: {
    rig: wireRequired('text'),
    slot: wireRequired('text'),
    clearanceU: wireRequired('positive'),
    setId: wireOptional('text'),
  },
  GameCrowd: {
    schemaVersion: wireRequired('const', GAME_WIRE_LIMITS.crowdBatVersion),
    texture: wireRequired('text'),
    meta: wireRequired('text'),
    boneCount: wireRequired('count'),
    texelsPerBone: wireRequired('const', 3),
    width: wireRequired('count'),
    height: wireRequired('count'),
    fps: wireRequired('count'),
    format: wireRequired('const', 'rgba16f'),
    clips: wireRequired('record', undefined, { values: 'GameCrowdClip' }),
    normalScale: wireOptional('vec3'),
  },
  GameCrowdClip: {
    id: wireRequired('index'),
    startRow: wireRequired('index'),
    frameCount: wireRequired('count'),
    durationSeconds: wireRequired('nonneg', undefined, { unit: 's' }),
    loop: wireRequired('enum', ['once', 'loop', 'hold_on_last_frame']),
  },
  GameNineSlice: {
    left: wireRequired('index'),
    right: wireRequired('index'),
    top: wireRequired('index'),
    bottom: wireRequired('index'),
  },
  GameSoundVariant: {
    id: wireRequired('text'),
    file: wireRequired('text'),
    durationSeconds: wireRequired('positive', undefined, { unit: 's' }),
    sampleRate: wireRequired('const', GAME_SOUND_SAMPLE_RATE),
    channels: wireRequired('enum', [1, 2]),
    frames: wireRequired('count', undefined, { max: GAME_SOUND_MAX_FRAMES }),
    playback: wireRequired('record', undefined, {
      discriminant: 'kind',
      variants: { oneshot: 'GamePlaybackOneshot', loop: 'GamePlaybackLoop' },
    }),
    stream: wireRequired('flag'),
    codec: wireOptional('const', 'ogg'),
  },
  ...BAKED_PLAYBACK_WIRES,
} as const satisfies Readonly<Record<string, WireTable>>;
