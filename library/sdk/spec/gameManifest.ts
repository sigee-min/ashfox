/**
 * Canonical engine-agnostic `assets.json` (`ashfox-game-assets`) wire contract
 * (Layer 1 spec SSOT).
 *
 * The game-pack writer and reader in `packages/asset-build` and every engine
 * SDK read game asset manifests through this one schema: the Three.js SDK
 * inlines this module verbatim, and the Godot and Unity generators project the
 * `GAME_*_WIRE` tables into their runtimes. Readers fail closed: a missing or
 * mismatched `format` or `version`, an unknown or malformed top-level, asset,
 * file, shared-texture or sprite-atlas field, an unknown asset kind, an empty
 * asset list, or a duplicate asset id is rejected before any file is fetched.
 * Nested kind payloads (`colliders`, `crowd`, sound `variants`, ...) are checked
 * as containers here; the pack reader checks their contents.
 *
 * The only import is the sibling rule engine `wire.ts`, which the Three.js
 * bundle inlines ahead of this module.
 */

import {
  isWireRecord,
  wireOptional,
  wireRecordError,
  wireRequired,
  type WireTable,
} from './wire.ts';

export const GAME_ASSETS_FORMAT = 'ashfox-game-assets';
export const GAME_ASSETS_VERSION = 1;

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
    filter: wireRequired('text'),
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
    loop: wireRequired('text'),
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
    codec: wireRequired('text'),
    variants: wireRequired('list'),
  },
} as const satisfies Readonly<Record<string, WireTable>>;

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

const gameAssetError = (asset: unknown, label: string, ids: Set<string>): string | null => {
  const kind = isWireRecord(asset) ? asset.kind : undefined;
  if (!isGameAssetKind(kind)) return `${label}.kind is not a known asset kind`;
  const error =
    wireRecordError(asset, GAME_ASSET_WIRES[kind], label, true) ??
    gameFilesError(isWireRecord(asset) ? asset.files : undefined, `${label}.files`);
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

const gameAssetListError = (assets: unknown): string | null => {
  if (!Array.isArray(assets) || assets.length === 0) return 'manifest.assets must be non-empty';
  const ids = new Set<string>();
  for (let i = 0; i < assets.length; i += 1) {
    const error = gameAssetError(assets[i], `assets[${i}]`, ids);
    if (error !== null) return error;
  }
  return null;
};

/** Returns null for a valid game asset manifest, else the first wire violation. */
const gameAssetsWireError = (value: unknown): string | null => {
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
  return gameAssetListError(value.assets);
};

const failGameAssets = (message: string): never => {
  throw new Error(`Game asset manifest: ${message}`);
};

function assertGameAssetsManifest(
  value: unknown,
  onFail: (message: string) => never,
): asserts value is GameAssetsWire {
  const error = gameAssetsWireError(value);
  if (error !== null) onFail(error);
}

/**
 * Validates a parsed `assets.json` against the canonical wire schema. Any
 * violation goes to `onFail`, which throws `Game asset manifest: ...` by default.
 */
export const readGameAssetsManifest = (
  value: unknown,
  onFail: (message: string) => never = failGameAssets,
): GameAssetsWire => {
  assertGameAssetsManifest(value, onFail);
  return value;
};
