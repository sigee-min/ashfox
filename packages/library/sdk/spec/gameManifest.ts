/**
 * Canonical engine-agnostic `manifest.json` (`ashfox-game-assets`) wire and
 * nested semantic contract (Layer 1 spec SSOT).
 *
 * Shared by `packages/asset-build` and every engine SDK (Three.js inlines this
 * module verbatim after `wire.ts` and `playback.ts`; Godot and Unity project
 * the same portable schema tables). Fails closed on top-level, per-kind,
 * and nested payloads before any file is fetched.
 */

import {
  isWireRecord,
  isWireWhole,
  wireOptional,
  wireRecordError,
  wireRequired,
  type WireRegistry,
  type WireTable,
} from './wire.ts';
import { isBakedLoopFrameCount, type SoundPlayback } from './playback.ts';

import { GAME_NESTED_WIRES, GAME_WIRE_LIMITS } from './gameNested.ts';
export { GAME_NESTED_WIRES, GAME_WIRE_LIMITS } from './gameNested.ts';

export const GAME_ASSETS_FORMAT = 'ashfox-game-assets';
export const GAME_ASSETS_VERSION = 1;

/** Single authority for the memory/streaming split of game-pack sound variants. */
export const isStreamedSoundVariant = (
  playbackKind: string,
  frames: number,
  sampleRate: number,
): boolean =>
  playbackKind === 'loop' || frames >= GAME_WIRE_LIMITS.soundStreamMinSeconds * sampleRate;

/** Closed top-level key set of a game asset manifest. */
export const GAME_ASSETS_WIRE = {
  format: wireRequired('const', GAME_ASSETS_FORMAT),
  version: wireRequired('const', GAME_ASSETS_VERSION),
  sharedTextures: wireOptional('list', undefined, { items: 'GameFile', nonEmpty: true }),
  spriteAtlas: wireOptional('record', undefined, { ref: 'GameSpriteAtlas' }),
  assets: wireRequired('list'),
} as const satisfies WireTable;

/** Closed key set of every file record (`files[]`, `sharedTextures[]`, `spriteAtlas.*`). */
export const GAME_FILE_WIRE = {
  path: wireRequired('text'),
  sha256: wireRequired('text'),
  byteLength: wireRequired('index'),
} as const satisfies WireTable;

/** Closed key set of `spriteAtlas`, the packed atlas image and its `ashfox-sprite-atlas` doc. */
export const GAME_SPRITE_ATLAS_WIRE = {
  image: wireRequired('record', undefined, { ref: 'GameFile' }),
  manifest: wireRequired('record', undefined, { ref: 'GameFile' }),
} as const satisfies WireTable;

const GLTF2 = 'gltf2';
const GAME_FILES_RULE = wireRequired('list', undefined, { items: 'GameFile', nonEmpty: true });

/** Closed key set of each asset kind, including the shared `id`, `kind` and `files`. */
export const GAME_ASSET_WIRES = {
  model: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'model'),
    files: GAME_FILES_RULE,
    model: wireRequired('text'),
    coordinateSystem: wireRequired('const', GLTF2),
    unitsPerMeter: wireRequired('positive'),
    clips: wireRequired('list', undefined, { items: 'GameModelClip' }),
    requiredExtensions: wireRequired('texts'),
    colliders: wireOptional('record', undefined, { ref: 'GameColliderSet' }),
    damageState: wireOptional('record', undefined, { ref: 'GameDamageState' }),
    rig: wireOptional('record', undefined, { ref: 'GameRig' }),
    armor: wireOptional('record', undefined, { ref: 'GameArmor' }),
    crowd: wireOptional('record', undefined, { ref: 'GameCrowd' }),
  },
  structure: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'structure'),
    files: GAME_FILES_RULE,
    model: wireRequired('text'),
    meta: wireRequired('text'),
    coordinateSystem: wireRequired('const', GLTF2),
    unitsPerBlock: wireRequired('const', 1),
    requiredExtensions: wireRequired('texts'),
    size: wireRequired('count3'),
    zoneCount: wireRequired('index'),
    lightCount: wireRequired('index'),
    interactableCount: wireRequired('index'),
  },
  sprite: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'sprite'),
    files: GAME_FILES_RULE,
    image: wireRequired('text'),
    width: wireRequired('count'),
    height: wireRequired('count'),
    pixelsPerUnit: wireRequired('positive'),
    filter: wireRequired('enum', ['nearest', 'linear']),
    nineSlice: wireOptional('record', undefined, { ref: 'GameNineSlice' }),
  },
  vfx: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'vfx'),
    files: GAME_FILES_RULE,
    model: wireRequired('text'),
    vfxSpec: wireRequired('text'),
    coordinateSystem: wireRequired('const', GLTF2),
    requiredExtensions: wireRequired('texts'),
    loop: wireRequired('enum', ['once', 'loop']),
    durationSeconds: wireRequired('positive', undefined, { unit: 's' }),
  },
  world: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'world'),
    files: GAME_FILES_RULE,
    meta: wireRequired('text'),
    coordinateSystem: wireRequired('const', GLTF2),
    size: wireRequired('positive', undefined, { unit: 'm' }),
    chunkSize: wireRequired('positive', undefined, { unit: 'm' }),
    chunkCount: wireRequired('count'),
  },
  sound: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'sound'),
    files: GAME_FILES_RULE,
    codec: wireRequired('enum', ['wav', 'ogg']),
    variants: wireRequired('list', undefined, {
      items: 'GameSoundVariant',
      nonEmpty: true,
    }),
  },
} as const satisfies Readonly<Record<string, WireTable>>;

const GAME_WIRE_REGISTRY: WireRegistry = {
  GameManifest: GAME_ASSETS_WIRE,
  GameFile: GAME_FILE_WIRE,
  GameSpriteAtlas: GAME_SPRITE_ATLAS_WIRE,
  ...GAME_NESTED_WIRES,
};

/** Delivered sound variant accepted by the canonical manifest reader. */
export interface GameSoundVariant {
  readonly id: string;
  readonly file: string;
  readonly durationSeconds: number;
  readonly sampleRate: typeof GAME_WIRE_LIMITS.soundSampleRate;
  readonly channels: 1 | 2;
  readonly frames: number;
  readonly playback: SoundPlayback;
  readonly stream: boolean;
  readonly codec?: 'ogg';
}

export type GameAssetKind = keyof typeof GAME_ASSET_WIRES;

export interface GameFileWire {
  readonly path: string;
  readonly sha256: string;
  readonly byteLength: number;
}

/** Fields every reader may rely on for each `assets[]` entry after `readGameAssetsManifest`. */
export interface GameAssetWire {
  readonly id: string;
  readonly kind: GameAssetKind;
  readonly files: readonly GameFileWire[];
}

/** Fields every reader may rely on after `readGameAssetsManifest`. */
export interface GameAssetsWire {
  readonly format: typeof GAME_ASSETS_FORMAT;
  readonly version: typeof GAME_ASSETS_VERSION;
  readonly sharedTextures?: readonly GameFileWire[];
  readonly spriteAtlas?: { readonly image: GameFileWire; readonly manifest: GameFileWire };
  readonly assets: readonly GameAssetWire[];
}

const isGameAssetKind = (kind: unknown): kind is GameAssetKind =>
  typeof kind === 'string' && Object.hasOwn(GAME_ASSET_WIRES, kind);

const crowdSemanticsError = (
  raw: Readonly<Record<string, unknown>>,
  label: string,
): string | null => {
  if (Number(raw.width) !== Number(raw.boneCount) * 3) {
    return `${label}.width must equal boneCount * 3`;
  }
  if (Number(raw.fps) > GAME_WIRE_LIMITS.crowdMaxFps) {
    return `${label}.fps must be <= ${GAME_WIRE_LIMITS.crowdMaxFps}`;
  }
  if (
    Object.hasOwn(raw, 'normalScale') &&
    (raw.normalScale as readonly number[]).some((v) => v < 0)
  ) {
    return `${label}.normalScale entries must be non-negative`;
  }
  return crowdClipError(raw.clips, raw.height, label);
};

// Direct SDK bindings already have the metadata, so only manifests require its sidecar path.
export const crowdBindingError = (raw: unknown, label: string): string | null => {
  const err = wireRecordError(
    raw,
    {
      ...GAME_NESTED_WIRES.GameCrowd,
      meta: { ...GAME_NESTED_WIRES.GameCrowd.meta, required: false },
    },
    label,
    true,
    GAME_WIRE_REGISTRY,
  );
  return err !== null || !isWireRecord(raw) ? err : crowdSemanticsError(raw, label);
};

export const crowdClipError = (clips: unknown, height: unknown, label: string): string | null => {
  if (!isWireRecord(clips)) return `${label}.clips must be an object`;
  if (!isWireWhole(height, 1)) return `${label}.height must be a positive integer`;
  for (const [name, clip] of Object.entries(clips)) {
    const path = `${label}.clips.${name}`;
    const err = wireRecordError(clip, GAME_NESTED_WIRES.GameCrowdClip, path, true);
    if (err !== null || !isWireRecord(clip)) return err;
    if (Number(clip.startRow) > Number(height) - Number(clip.frameCount)) {
      return `${path} exceeds BAT texture height ${height}`;
    }
  }
  return null;
};

/** Closed 9-slice margins in non-negative integer texels. */
export interface SpriteNineSlice {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** Validates closed non-negative integer 9-slice margins and optional non-empty center bounds. */
export const spriteNineSliceError = (
  value: unknown,
  bounds?: { readonly width: number; readonly height: number },
  label = 'nineSlice',
): string | null => {
  const err = wireRecordError(value, GAME_NESTED_WIRES.GameNineSlice, label, true);
  if (err !== null || !isWireRecord(value) || !bounds) return err;
  return Number(value.left) + Number(value.right) < bounds.width &&
    Number(value.top) + Number(value.bottom) < bounds.height
    ? null
    : `${label} margins exceed sprite dimensions`;
};

const gameModelSemanticsError = (
  asset: Readonly<Record<string, unknown>>,
  label: string,
): string | null => {
  if (Object.hasOwn(asset, 'rig')) {
    const seen = new Set<string>();
    for (const slot of (asset.rig as Readonly<Record<string, unknown>>)
      .slots as readonly string[]) {
      if (seen.has(slot)) return `${label}.rig.slots duplicates slot '${slot}'`;
      seen.add(slot);
    }
  }
  return Object.hasOwn(asset, 'crowd')
    ? crowdSemanticsError(asset.crowd as Readonly<Record<string, unknown>>, `${label}.crowd`)
    : null;
};

const gameSoundSemanticsError = (
  asset: Readonly<Record<string, unknown>>,
  label: string,
): string | null => {
  const codec = String(asset.codec);
  const variants = asset.variants as readonly Readonly<Record<string, unknown>>[];
  const ids = new Set<string>();
  for (let i = 0; i < variants.length; i += 1) {
    const v = variants[i]!;
    const vLabel = `${label}.variants[${i}]`;
    const id = String(v.id);
    if (ids.has(id)) return `${vLabel} duplicates variant id '${id}'`;
    ids.add(id);
    const frames = Number(v.frames);
    if (Math.round(Number(v.durationSeconds) * GAME_WIRE_LIMITS.soundSampleRate) !== frames) {
      return `${vLabel}.durationSeconds must equal frames / ${GAME_WIRE_LIMITS.soundSampleRate}`;
    }
    const playback = v.playback as Readonly<Record<string, unknown>>;
    if (playback.kind === 'loop') {
      if (playback.endFrame !== frames)
        return `${vLabel}.playback.endFrame must equal variant frames`;
      if (!isBakedLoopFrameCount(frames)) {
        return `${vLabel}.playback loop requires at least ${GAME_WIRE_LIMITS.soundMinLoopFrames} delivered frames`;
      }
    }
    if (
      v.stream !==
      isStreamedSoundVariant(String(playback.kind), frames, GAME_WIRE_LIMITS.soundSampleRate)
    ) {
      return `${vLabel}.stream does not match playback/duration streaming policy`;
    }
    if (Object.hasOwn(v, 'codec') && (codec !== 'wav' || v.stream !== true)) {
      return `${vLabel}.codec override is only valid for streamed variants in wav packs`;
    }
  }
  return null;
};

const gameAssetSemanticsError = (
  asset: Readonly<Record<string, unknown>>,
  kind: GameAssetKind,
  label: string,
): string | null => {
  if (kind === 'model') return gameModelSemanticsError(asset, label);
  if (kind === 'sprite' && Object.hasOwn(asset, 'nineSlice')) {
    return spriteNineSliceError(
      asset.nineSlice,
      { width: Number(asset.width), height: Number(asset.height) },
      `${label}.nineSlice`,
    );
  }
  return kind === 'sound' ? gameSoundSemanticsError(asset, label) : null;
};

type SoundAssetWire = GameAssetWire & {
  readonly variants: readonly GameSoundVariant[];
};

const gameAssetsWireError = (value: unknown, soundAssets: number[]): string | null => {
  const error = wireRecordError(value, GAME_ASSETS_WIRE, 'manifest', true, GAME_WIRE_REGISTRY);
  if (error !== null || !isWireRecord(value)) return error;
  const assets = value.assets as readonly unknown[];
  if (assets.length === 0) return 'manifest.assets must be non-empty';
  const ids = new Set<string>();
  for (let i = 0; i < assets.length; i += 1) {
    const asset = assets[i];
    const label = `assets[${i}]`;
    const kind = isWireRecord(asset) ? asset.kind : undefined;
    if (!isGameAssetKind(kind)) return `${label}.kind is not a known asset kind`;
    const err =
      wireRecordError(asset, GAME_ASSET_WIRES[kind], label, true, GAME_WIRE_REGISTRY) ??
      gameAssetSemanticsError(asset as Readonly<Record<string, unknown>>, kind, label);
    if (err !== null) return err;
    const id = String((asset as Readonly<Record<string, unknown>>).id);
    if (ids.has(id)) return `${label} duplicates asset id '${id}'`;
    ids.add(id);
    if (kind === 'sound') soundAssets.push(i);
  }
  return null;
};

const failGameAssets = (message: string): never => {
  throw new Error(`Game asset manifest: ${message}`);
};

function assertGameAssetsManifest(
  value: unknown,
  onFail: (message: string) => never,
  soundAssets: number[],
): asserts value is GameAssetsWire {
  const error = gameAssetsWireError(value, soundAssets);
  if (error !== null) onFail(error);
}

/**
 * Validates `manifest.json` against the canonical wire and nested semantic
 * schema, then normalizes delivered sound durations from authoritative frame
 * counts without mutating the supplied document.
 */
export const readGameAssetsManifest = (
  value: unknown,
  onFail: (message: string) => never = failGameAssets,
): GameAssetsWire => {
  const soundAssets: number[] = [];
  assertGameAssetsManifest(value, onFail, soundAssets);
  let assets: GameAssetWire[] | undefined;
  for (const i of soundAssets) {
    const asset = value.assets[i] as SoundAssetWire;
    let variants: GameSoundVariant[] | undefined;
    for (let j = 0; j < asset.variants.length; j += 1) {
      const variant = asset.variants[j]!;
      const duration = variant.frames / GAME_WIRE_LIMITS.soundSampleRate;
      if (variant.durationSeconds === duration) continue;
      variants ??= [...asset.variants];
      variants[j] = { ...variant, durationSeconds: duration };
    }
    if (variants) {
      assets ??= [...value.assets];
      const normalized: SoundAssetWire = { ...asset, variants };
      assets[i] = normalized;
    }
  }
  return assets ? { ...value, assets } : value;
};
