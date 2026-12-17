/**
 * Canonical engine-agnostic `manifest.json` (`ashfox-game-assets`) wire and
 * nested semantic contract (Layer 1 spec SSOT).
 *
 * Shared by `packages/asset-build` and every engine SDK (Three.js inlines this
 * module verbatim after `wire.ts` and `playback.ts`; Godot and Unity project
 * `GAME_*_WIRE` and `GAME_WIRE_LIMITS`). Fails closed on top-level, per-kind,
 * and nested payloads before any file is fetched.
 */

import {
  isWireRecord,
  isWireWhole,
  wireOptional,
  wireRecordError,
  wireRequired,
  type WireTable,
} from './wire.ts';
import { bakedPlaybackError, type SoundPlayback } from './playback.ts';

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
  sharedTextures: wireOptional('list'),
  spriteAtlas: wireOptional('record'),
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
  image: wireRequired('record'),
  manifest: wireRequired('record'),
} as const satisfies WireTable;

const GLTF2 = 'gltf2';

/** Closed key set of each asset kind, including the shared `id`, `kind` and `files`. */
export const GAME_ASSET_WIRES = {
  model: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'model'),
    files: wireRequired('list'),
    model: wireRequired('text'),
    coordinateSystem: wireRequired('const', GLTF2),
    unitsPerMeter: wireRequired('positive'),
    clips: wireRequired('list'),
    requiredExtensions: wireRequired('texts'),
    colliders: wireOptional('record'),
    damageState: wireOptional('record'),
    rig: wireOptional('record'),
    armor: wireOptional('record'),
    crowd: wireOptional('record'),
  },
  structure: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'structure'),
    files: wireRequired('list'),
    model: wireRequired('text'),
    meta: wireRequired('text'),
    coordinateSystem: wireRequired('const', GLTF2),
    unitsPerBlock: wireRequired('const', 1),
    requiredExtensions: wireRequired('texts'),
    size: wireRequired('list'),
    zoneCount: wireRequired('index'),
    lightCount: wireRequired('index'),
    interactableCount: wireRequired('index'),
  },
  sprite: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'sprite'),
    files: wireRequired('list'),
    image: wireRequired('text'),
    width: wireRequired('count'),
    height: wireRequired('count'),
    pixelsPerUnit: wireRequired('positive'),
    filter: wireRequired('enum', ['nearest', 'linear']),
    nineSlice: wireOptional('record'),
  },
  vfx: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'vfx'),
    files: wireRequired('list'),
    model: wireRequired('text'),
    vfxSpec: wireRequired('text'),
    coordinateSystem: wireRequired('const', GLTF2),
    requiredExtensions: wireRequired('texts'),
    loop: wireRequired('enum', ['once', 'loop']),
    durationSeconds: wireRequired('positive'),
  },
  world: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'world'),
    files: wireRequired('list'),
    meta: wireRequired('text'),
    coordinateSystem: wireRequired('const', GLTF2),
    size: wireRequired('positive'),
    chunkSize: wireRequired('positive'),
    chunkCount: wireRequired('count'),
  },
  sound: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'sound'),
    files: wireRequired('list'),
    codec: wireRequired('enum', ['wav', 'ogg']),
    variants: wireRequired('list'),
  },
} as const satisfies Readonly<Record<string, WireTable>>;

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

const gameFilesError = (files: unknown, label: string): string | null => {
  if (!Array.isArray(files) || files.length === 0) return `${label} must be a non-empty list`;
  for (let i = 0; i < files.length; i += 1) {
    const error = wireRecordError(files[i], GAME_FILE_WIRE, `${label}[${i}]`, true);
    if (error !== null) return error;
  }
  return null;
};

const gameColliderItemError = (item: unknown, label: string): string | null => {
  if (!isWireRecord(item)) return `${label} must be an object`;
  if (item.shape === 'capsule')
    return wireRecordError(item, GAME_NESTED_WIRES.GameColliderCapsule, label, true);
  if (item.shape === 'box')
    return wireRecordError(item, GAME_NESTED_WIRES.GameColliderBox, label, true);
  return `${label}.shape must be 'capsule' or 'box'`;
};

const gameCollidersError = (raw: unknown, label: string): string | null => {
  const err = wireRecordError(raw, GAME_NESTED_WIRES.GameColliderSet, label, true);
  if (err !== null || !isWireRecord(raw)) return err;
  const aabbErr = wireRecordError(raw.aabb, GAME_NESTED_WIRES.GameAabb, `${label}.aabb`, true);
  if (aabbErr !== null) return aabbErr;
  const colliders = raw.colliders as readonly unknown[];
  for (let i = 0; i < colliders.length; i += 1) {
    const itemErr = gameColliderItemError(colliders[i], `${label}.colliders[${i}]`);
    if (itemErr !== null) return itemErr;
  }
  if (!Object.hasOwn(raw, 'hitzones')) return null;
  const hitzones = raw.hitzones as readonly unknown[];
  for (let i = 0; i < hitzones.length; i += 1) {
    const hzErr = wireRecordError(
      hitzones[i],
      GAME_NESTED_WIRES.GameHitZone,
      `${label}.hitzones[${i}]`,
      true,
    );
    if (hzErr !== null) return hzErr;
  }
  return null;
};

const gameRigError = (raw: unknown, label: string): string | null => {
  const err = wireRecordError(raw, GAME_NESTED_WIRES.GameRig, label, true);
  if (err !== null || !isWireRecord(raw)) return err;
  const seen = new Set<string>();
  for (const slot of raw.slots as readonly string[]) {
    if (seen.has(slot)) return `${label}.slots duplicates slot '${slot}'`;
    seen.add(slot);
  }
  return null;
};

const crowdValidator =
  (wire: WireTable) =>
  (raw: unknown, label: string): string | null => {
    const err = wireRecordError(raw, wire, label, true);
    if (err !== null || !isWireRecord(raw)) return err;
    const boneCount = Number(raw.boneCount);
    if (Number(raw.width) !== boneCount * 3) return `${label}.width must equal boneCount * 3`;
    if (Number(raw.fps) > GAME_WIRE_LIMITS.crowdMaxFps)
      return `${label}.fps must be <= ${GAME_WIRE_LIMITS.crowdMaxFps}`;
    if (Object.hasOwn(raw, 'normalScale')) {
      const ns = raw.normalScale as readonly number[];
      if (ns.some((v) => v < 0)) return `${label}.normalScale entries must be non-negative`;
    }
    return crowdClipError(raw.clips, raw.height, label);
  };

const gameCrowdError = crowdValidator(GAME_NESTED_WIRES.GameCrowd);
// Direct SDK bindings already have the metadata, so only manifests require its sidecar path.
export const crowdBindingError = crowdValidator({
  ...GAME_NESTED_WIRES.GameCrowd,
  meta: { ...GAME_NESTED_WIRES.GameCrowd.meta, required: false },
});

export const crowdClipError = (clips: unknown, height: unknown, label: string): string | null => {
  if (!isWireRecord(clips)) return `${label}.clips must be an object`;
  if (!isWireWhole(height, 1)) return `${label}.height must be a positive integer`;
  for (const [name, clip] of Object.entries(clips)) {
    const path = `${label}.clips.${name}`;
    const err = wireRecordError(clip, GAME_NESTED_WIRES.GameCrowdClip, path, true);
    if (err !== null || !isWireRecord(clip)) return err;
    if (Number(clip.startRow) > Number(height) - Number(clip.frameCount))
      return `${path} exceeds BAT texture height ${height}`;
  }
  return null;
};

const gameModelPayloadError = (
  asset: Readonly<Record<string, unknown>>,
  label: string,
): string | null => {
  const clips = asset.clips as readonly unknown[];
  for (let i = 0; i < clips.length; i += 1) {
    const err = wireRecordError(
      clips[i],
      GAME_NESTED_WIRES.GameModelClip,
      `${label}.clips[${i}]`,
      true,
    );
    if (err !== null) return err;
  }
  if (Object.hasOwn(asset, 'colliders')) {
    const err = gameCollidersError(asset.colliders, `${label}.colliders`);
    if (err !== null) return err;
  }
  if (Object.hasOwn(asset, 'damageState')) {
    const err = wireRecordError(
      asset.damageState,
      GAME_NESTED_WIRES.GameDamageState,
      `${label}.damageState`,
      true,
    );
    if (err !== null) return err;
  }
  if (Object.hasOwn(asset, 'rig')) {
    const err = gameRigError(asset.rig, `${label}.rig`);
    if (err !== null) return err;
  }
  if (Object.hasOwn(asset, 'armor')) {
    const err = wireRecordError(asset.armor, GAME_NESTED_WIRES.GameArmor, `${label}.armor`, true);
    if (err !== null) return err;
  }
  return Object.hasOwn(asset, 'crowd') ? gameCrowdError(asset.crowd, `${label}.crowd`) : null;
};

const gameStructurePayloadError = (
  asset: Readonly<Record<string, unknown>>,
  label: string,
): string | null => {
  const size = asset.size;
  if (!Array.isArray(size) || size.length !== 3 || !size.every((dim) => isWireWhole(dim, 1))) {
    return `${label}.size must be a 3-tuple of positive integers`;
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

const gameSpritePayloadError = (
  asset: Readonly<Record<string, unknown>>,
  label: string,
): string | null =>
  Object.hasOwn(asset, 'nineSlice')
    ? spriteNineSliceError(
        asset.nineSlice,
        { width: Number(asset.width), height: Number(asset.height) },
        `${label}.nineSlice`,
      )
    : null;

const gameSoundVariantError = (
  raw: unknown,
  codec: string,
  ids: Set<string>,
  label: string,
): string | null => {
  const err = wireRecordError(raw, GAME_NESTED_WIRES.GameSoundVariant, label, true);
  if (err !== null || !isWireRecord(raw)) return err;
  const id = String(raw.id);
  if (ids.has(id)) return `${label} duplicates variant id '${id}'`;
  const frames = Number(raw.frames);
  if (frames > GAME_WIRE_LIMITS.soundMaxFrames) {
    return `${label}.frames must not exceed ${GAME_WIRE_LIMITS.soundMaxFrames}`;
  }
  if (Math.round(Number(raw.durationSeconds) * GAME_WIRE_LIMITS.soundSampleRate) !== frames) {
    return `${label}.durationSeconds must equal frames / ${GAME_WIRE_LIMITS.soundSampleRate}`;
  }
  const playbackErr = bakedPlaybackError(raw.playback, frames, `${label}.playback`);
  if (playbackErr !== null) return playbackErr;
  const playbackKind = String((raw.playback as Readonly<Record<string, unknown>>).kind);
  if (
    raw.stream !== isStreamedSoundVariant(playbackKind, frames, GAME_WIRE_LIMITS.soundSampleRate)
  ) {
    return `${label}.stream does not match playback/duration streaming policy`;
  }
  if (Object.hasOwn(raw, 'codec') && (codec !== 'wav' || raw.stream !== true)) {
    return `${label}.codec override is only valid for streamed variants in wav packs`;
  }
  ids.add(id);
  return null;
};

const gameSoundPayloadError = (
  asset: Readonly<Record<string, unknown>>,
  label: string,
): string | null => {
  const variants = asset.variants;
  if (!Array.isArray(variants) || variants.length === 0) {
    return `${label}.variants must be a non-empty list`;
  }
  const codec = String(asset.codec);
  const ids = new Set<string>();
  for (let i = 0; i < variants.length; i += 1) {
    const err = gameSoundVariantError(variants[i], codec, ids, `${label}.variants[${i}]`);
    if (err !== null) return err;
  }
  return null;
};

const gameAssetPayloadError = (
  asset: Readonly<Record<string, unknown>>,
  kind: GameAssetKind,
  label: string,
): string | null => {
  if (kind === 'model') return gameModelPayloadError(asset, label);
  if (kind === 'structure') return gameStructurePayloadError(asset, label);
  if (kind === 'sprite') return gameSpritePayloadError(asset, label);
  if (kind === 'sound') return gameSoundPayloadError(asset, label);
  return null;
};

const gameAssetError = (asset: unknown, label: string, ids: Set<string>): string | null => {
  const kind = isWireRecord(asset) ? asset.kind : undefined;
  if (!isGameAssetKind(kind)) return `${label}.kind is not a known asset kind`;
  const error =
    wireRecordError(asset, GAME_ASSET_WIRES[kind], label, true) ??
    gameFilesError(isWireRecord(asset) ? asset.files : undefined, `${label}.files`) ??
    (isWireRecord(asset) ? gameAssetPayloadError(asset, kind, label) : null);
  if (error !== null) return error;
  const id = isWireRecord(asset) ? String(asset.id) : '';
  if (ids.has(id)) return `${label} duplicates asset id '${id}'`;
  ids.add(id);
  return null;
};

const gameSpriteAtlasError = (atlas: unknown): string | null =>
  wireRecordError(atlas, GAME_SPRITE_ATLAS_WIRE, 'spriteAtlas', true) ??
  (isWireRecord(atlas)
    ? (wireRecordError(atlas.image, GAME_FILE_WIRE, 'spriteAtlas.image', true) ??
      wireRecordError(atlas.manifest, GAME_FILE_WIRE, 'spriteAtlas.manifest', true))
    : null);

type SoundAssetWire = GameAssetWire & {
  readonly variants: readonly GameSoundVariant[];
};

const gameAssetListError = (assets: unknown, soundAssets: number[]): string | null => {
  if (!Array.isArray(assets) || assets.length === 0) return 'manifest.assets must be non-empty';
  const ids = new Set<string>();
  for (let i = 0; i < assets.length; i += 1) {
    const asset: unknown = assets[i];
    const error = gameAssetError(asset, `assets[${i}]`, ids);
    if (error !== null) return error;
    if (isWireRecord(asset) && asset.kind === 'sound') {
      soundAssets.push(i);
    }
  }
  return null;
};

/** Returns null for a valid game asset manifest, else the first wire violation. */
const gameAssetsWireError = (value: unknown, soundAssets: number[]): string | null => {
  const error = wireRecordError(value, GAME_ASSETS_WIRE, 'manifest', true);
  if (error !== null || !isWireRecord(value)) return error;
  if (Object.hasOwn(value, 'sharedTextures')) {
    const shared = gameFilesError(value.sharedTextures, 'sharedTextures');
    if (shared !== null) return shared;
  }
  if (Object.hasOwn(value, 'spriteAtlas')) {
    const atlas = gameSpriteAtlasError(value.spriteAtlas);
    if (atlas !== null) return atlas;
  }
  return gameAssetListError(value.assets, soundAssets);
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
      const variant = asset.variants[j];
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
