import { wireRecordError, wireOptional, wireRequired, type WireTable } from './wire.ts';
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

export const LEAF_MOTIONS = [
  'hinge_x',
  'hinge_y',
  'hinge_z',
  'slide_x',
  'slide_y',
  'slide_z',
] as const;

/** Mesh, primitive, first index, index count and rigid part (zero is fixed).
 * Boxes are grouped by ascending legal code in cell sixteenths. */
export interface ModelBlock {
  readonly mask: number;
  readonly cues: readonly (readonly number[])[];
  /** Column-major bind frames in part order and dequantization per distinct mesh in run order. */
  readonly frames: readonly (readonly number[])[];
  readonly meshes: readonly (readonly number[])[];
  readonly boxes: readonly (readonly [number, number, number, number, number, number])[];
  readonly runs: readonly [number, number, number, number, number][];
}
export interface ModelStates {
  readonly initial: number;
  readonly parts: readonly {
    readonly joint: string;
    readonly motion: (typeof LEAF_MOTIONS)[number];
  }[];
  readonly poses: readonly {
    readonly name: string;
    readonly code: number;
    readonly values: readonly number[];
  }[];
  readonly transitions: readonly {
    readonly from: number;
    readonly to: number;
    readonly duration: number;
    readonly cues: readonly {
      readonly kind: 'sound' | 'vfx';
      readonly name: string;
    }[];
  }[];
}

type GamePoint = readonly [number, number, number];

/** Solid vertices and socket origins are in parent bone space, in metres. */
export type GameSolid =
  | {
      readonly shape: 'box';
      readonly bone: string;
      readonly min: GamePoint;
      readonly max: GamePoint;
    }
  | { readonly shape: 'convex'; readonly bone: string; readonly vertices: readonly GamePoint[] };

export interface GameHitZone {
  readonly id: string;
  readonly bone: string;
  readonly shape: 'box' | 'capsule' | 'sphere';
  readonly multiplier: number;
  readonly tag: string;
  readonly center: GamePoint;
  readonly localCenter: GamePoint;
  readonly size?: GamePoint;
  readonly min?: GamePoint;
  readonly max?: GamePoint;
  readonly radius?: number;
  readonly height?: number;
}

/** Metres in the GLB rest frame. An empty solid list never contributes contacts. */
export interface GameColliderSet {
  readonly profile: 'creature' | 'prop' | 'block';
  readonly aabb: { readonly min: GamePoint; readonly max: GamePoint };
  readonly colliders: readonly GameSolid[];
  readonly spaces?: readonly GameSpace[];
  readonly hitzones?: readonly GameHitZone[];
}

/** Bottom-centred socket. Rotate by XYZ degrees before applying the bone pose.
 * Entry and exit are outward displacements in socket axes from the lifted load. */
export interface GameSpace {
  readonly id: string;
  readonly bone: string;
  readonly role: 'cargo' | 'seat';
  readonly origin: GamePoint;
  readonly rotation: GamePoint;
  readonly mirror: boolean;
  readonly capacity: GamePoint;
  readonly load: GamePoint;
  readonly lift: number;
  readonly entry: GamePoint;
  readonly exit: GamePoint;
  readonly state?: string;
  readonly clip?: string;
  readonly time: number;
}

/** A route lifts vertically then moves on one signed socket axis. */
export const spaceFitError = (space: GameSpace): string | null => {
  const { capacity, load, lift, entry, exit } = space;
  if (space.state !== undefined && (space.clip !== undefined || space.time !== 0))
    return 'conflicting access poses';
  if (lift < 0 || space.time < 0) return 'lift and time must be nonnegative';
  if (!load.every((v, i) => v > 0 && v <= capacity[i]!))
    return 'load must be positive and fit capacity';
  for (const offset of [entry, exit]) {
    const axis = offset.findIndex((v) => v !== 0);
    if (axis < 0 || offset.filter((v) => v !== 0).length !== 1 || offset[1] < 0)
      return 'port must follow one outward axis';
    const outside =
      axis === 1
        ? lift + offset[1] >= capacity[1]
        : Math.abs(offset[axis]!) >= (capacity[axis]! + load[axis]!) / 2;
    if (!outside) return 'port must clear the interior';
  }
  return null;
};

export const spaceListError = (raw: unknown, label: string): string | null => {
  if (!Array.isArray(raw)) return label + ' must be a list';
  const ids = new Set<string>();
  for (const [i, space] of (raw as GameSpace[]).entries()) {
    const error = wireRecordError(space, GAME_NESTED_WIRES.GameSpace, `${label}[${i}]`, true);
    if (error) return error;
    if (ids.has(space.id)) return label + ' repeats a socket';
    ids.add(space.id);
    const issue = spaceFitError(space);
    if (issue) return label + ' ' + issue;
    if (space.clip === undefined && space.time !== 0) return label + ' invalid access pose';
  }
  return null;
};

export interface GameCrowdClip {
  readonly clipId: string;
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
    clipId: wireRequired('text'),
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
    spaces: wireOptional('list'),
    hitzones: wireOptional('list'),
  },
  GameColliderConvex: {
    shape: wireRequired('const', 'convex'),
    bone: wireRequired('text'),
    vertices: wireRequired('list'),
  },
  GameColliderBox: {
    shape: wireRequired('const', 'box'),
    bone: wireRequired('text'),
    min: wireRequired('vec3'),
    max: wireRequired('vec3'),
  },
  GameSpace: {
    id: wireRequired('text'),
    bone: wireRequired('text'),
    role: wireRequired('enum', ['cargo', 'seat']),
    origin: wireRequired('vec3'),
    rotation: wireRequired('vec3'),
    mirror: wireRequired('flag'),
    capacity: wireRequired('vec3'),
    load: wireRequired('vec3'),
    lift: wireRequired('nonneg'),
    entry: wireRequired('vec3'),
    exit: wireRequired('vec3'),
    state: wireOptional('text'),
    clip: wireOptional('text'),
    time: wireRequired('nonneg'),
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
    clipId: wireRequired('text'),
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
