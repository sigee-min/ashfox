import { wireOptional, wireRequired, type WireTable } from './wire.ts';
import { BAKED_PLAYBACK_WIRES, MIN_BAKED_LOOP_FRAMES } from './playback.ts';

const GAME_SOUND_STREAM_MIN_SECONDS = 6;
const GAME_SOUND_SAMPLE_RATE = 48000;
const GAME_SOUND_MAX_FRAMES = 1440000;
const GAME_CROWD_MAX_FPS = 120;
const CROWD_CLIP_LOOPS = ['once', 'loop', 'hold_on_last_frame'] as const;

/** Canonical numeric bounds shared by Node pack validation and all SDK runtimes. */
export const GAME_WIRE_LIMITS = {
  soundSampleRate: GAME_SOUND_SAMPLE_RATE,
  soundMinLoopFrames: MIN_BAKED_LOOP_FRAMES,
  soundMaxFrames: GAME_SOUND_MAX_FRAMES,
  soundStreamMinSeconds: GAME_SOUND_STREAM_MIN_SECONDS,
  crowdBatVersion: 2,
  crowdMaxFps: GAME_CROWD_MAX_FPS,
  crowdBatTexelsPerBone: 3,
  crowdBatBytesPerTexel: 8,
  crowdBatMaxAxis: 16_384,
  crowdBatMaxBytes: 64 * 1024 * 1024,
} as const;

export interface GameCrowdClip {
  readonly id: number;
  readonly startRow: number;
  readonly frameCount: number;
  readonly durationSeconds: number;
  readonly loop: (typeof CROWD_CLIP_LOOPS)[number];
}

export interface GameCrowdMeta {
  readonly schemaVersion: typeof GAME_WIRE_LIMITS.crowdBatVersion;
  readonly boneCount: number;
  readonly texelsPerBone: typeof GAME_WIRE_LIMITS.crowdBatTexelsPerBone;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly format: 'rgba16f';
  readonly normalScale?: readonly [number, number, number];
  readonly clips: Readonly<Record<string, GameCrowdClip>>;
}

/** Closed nested record tables projected into every engine SDK validator. */
export const GAME_NESTED_WIRES = {
  GameModelClip: {
    name: wireRequired('text'),
    durationSeconds: wireRequired('nonneg'),
  },
  GameAabb: {
    min: wireRequired('vec3'),
    max: wireRequired('vec3'),
  },
  GameColliderSet: {
    profile: wireRequired('enum', ['creature', 'prop', 'block']),
    aabb: wireRequired('record'),
    colliders: wireRequired('list'),
    hitzones: wireOptional('list'),
  },
  GameColliderCapsule: {
    shape: wireRequired('const', 'capsule'),
    axis: wireRequired('const', 'y'),
    center: wireRequired('vec3'),
    radius: wireRequired('positive'),
    height: wireRequired('positive'),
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
    radius: wireOptional('positive'),
    height: wireOptional('positive'),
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
    texelsPerBone: wireRequired('const', GAME_WIRE_LIMITS.crowdBatTexelsPerBone),
    width: wireRequired('count'),
    height: wireRequired('count'),
    fps: wireRequired('count'),
    format: wireRequired('const', 'rgba16f'),
    clips: wireRequired('record'),
    normalScale: wireOptional('vec3'),
  },
  GameCrowdClip: {
    id: wireRequired('index'),
    startRow: wireRequired('index'),
    frameCount: wireRequired('count'),
    durationSeconds: wireRequired('nonneg'),
    loop: wireRequired('enum', CROWD_CLIP_LOOPS),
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
    durationSeconds: wireRequired('positive'),
    sampleRate: wireRequired('const', GAME_SOUND_SAMPLE_RATE),
    channels: wireRequired('enum', [1, 2]),
    frames: wireRequired('count'),
    playback: wireRequired('record'),
    stream: wireRequired('flag'),
    codec: wireOptional('const', 'ogg'),
  },
  ...BAKED_PLAYBACK_WIRES,
} as const satisfies Readonly<Record<string, WireTable>>;
