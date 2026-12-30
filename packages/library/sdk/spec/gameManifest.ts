/**
 * Canonical engine-agnostic `manifest.json` (`ashfox-game-assets`) wire and
 * nested semantic contract (Layer 1 spec SSOT).
 *
 * Shared by `packages/asset-build` and every engine SDK (Three.js inlines this
 * module verbatim after `wire.ts` and `playback.ts`). Fails closed on top-level, per-kind,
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

import {
  GAME_NESTED_WIRES,
  LEAF_MOTIONS,
  GAME_WIRE_LIMITS,
  spaceListError,
  type GameSpace,
  type GameColliderSet,
  type GameHitZone,
  type ModelBlock,
  type ModelStates,
  type GameSolid,
} from './gameNested.ts';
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
  motions: wireOptional('list'),
  impacts: wireOptional('record'),
  uiTokens: wireOptional('record'),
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
    colliders: wireRequired('record'),
    damageState: wireOptional('record'),
    states: wireOptional('record'),
    block: wireOptional('record'),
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
    colliders: wireRequired('record'),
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
    image: wireOptional('text'),
    width: wireRequired('count'),
    height: wireRequired('count'),
    pixelsPerUnit: wireRequired('positive'),
    filter: wireOptional('enum', ['nearest', 'linear']),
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
    markStartSeconds: wireRequired('nonneg'),
  },
  /**
   * `meta` is the `current.json` of a published regional world, and `files` holds that one file.
   * The generation it names stands beside it under `generations/`, and its index lists every
   * other file with its digest. A loader checks `current.json` against its record and fails with
   * that reason when they differ: the world is newer than the manifest.
   */
  world: {
    id: wireRequired('text'),
    kind: wireRequired('const', 'world'),
    files: wireRequired('list'),
    meta: wireRequired('text'),
    coordinateSystem: wireRequired('const', GLTF2),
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
export type GameAssetWire = (
  | { readonly kind: 'model' | 'structure'; readonly colliders: GameColliderSet }
  | { readonly kind: Exclude<GameAssetKind, 'model' | 'structure'>; readonly colliders?: never }
) & {
  readonly id: string;
  readonly files: readonly GameFileWire[];
};

/** Narrow a validated manifest entry to the source canvas and world scale shared by its frames. */
export function isGameSprite(asset: GameAssetWire): asset is GameAssetWire & {
  readonly kind: 'sprite';
  readonly width: number;
  readonly height: number;
  readonly pixelsPerUnit: number;
  readonly nineSlice?: SpriteNineSlice;
} {
  return asset.kind === 'sprite';
}

/** Fields every reader may rely on after `readGameAssetsManifest`. */
export interface GameMotionSet {
  readonly id: string;
  readonly models: readonly string[];
  readonly sounds: readonly string[];
  readonly effects: readonly string[];
  readonly clips: readonly { name: string; clipId: string; durationSeconds: number }[];
  readonly file: GameFileWire;
}
export interface GameAssetsWire {
  readonly motions?: readonly GameMotionSet[];
  readonly format: typeof GAME_ASSETS_FORMAT;
  readonly version: typeof GAME_ASSETS_VERSION;
  readonly sharedTextures?: readonly GameFileWire[];
  readonly impacts?: GameFileWire;
  readonly uiTokens?: GameFileWire;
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

const gameListError = (
  items: readonly unknown[],
  wire: WireTable,
  label: string,
): string | null => {
  for (let i = 0; i < items.length; i += 1) {
    const err = wireRecordError(items[i], wire, `${label}[${i}]`, true);
    if (err !== null) return err;
  }
  return null;
};

const solidError = (item: unknown, label: string): string | null => {
  if (!isWireRecord(item)) return label + ' must be an object';
  const schema =
    item.shape === 'convex'
      ? GAME_NESTED_WIRES.GameColliderConvex
      : item.shape === 'box'
        ? GAME_NESTED_WIRES.GameColliderBox
        : null;
  if (!schema) return label + ".shape must be 'convex' or 'box'";
  const err = wireRecordError(item, schema, label, true);
  if (err) return err;
  const solid: GameSolid = item as GameSolid;
  if (solid.shape === 'box')
    return solid.min.every((v, i) => v < solid.max[i]!) ? null : label + ' invalid bounds';
  return solid.vertices.length >= 4 &&
    solid.vertices.every((v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite))
    ? null
    : label + ' invalid convex vertices';
};

const gameCollidersError = (
  raw: unknown,
  label: string,
  clips: readonly unknown[],
): string | null => {
  const err = wireRecordError(raw, GAME_NESTED_WIRES.GameColliderSet, label, true);
  if (err !== null || !isWireRecord(raw)) return err;
  const aabbErr = wireRecordError(raw.aabb, GAME_NESTED_WIRES.GameAabb, `${label}.aabb`, true);
  if (aabbErr !== null) return aabbErr;
  const { min, max } = raw.aabb as { min: number[]; max: number[] };
  if (min.some((v, i) => v > max[i]!)) return label + ' invalid bounds';
  const colliders = raw.colliders as readonly unknown[];
  for (let i = 0; i < colliders.length; i += 1) {
    const item = colliders[i];
    const itemLabel = `${label}.colliders[${i}]`;
    const itemErr = solidError(item, itemLabel);
    if (itemErr !== null) return itemErr;
  }
  if (Object.hasOwn(raw, 'spaces')) {
    const issue = spaceListError(raw.spaces, label + '.spaces');
    if (issue) return issue;
    for (const space of raw.spaces as GameSpace[]) {
      if (
        space.clip !== undefined &&
        !clips.some(
          (c) =>
            isWireRecord(c) && c.name === space.clip && Number(c.durationSeconds) >= space.time,
        )
      )
        return label + '.spaces invalid access pose';
    }
  }
  return hitZoneListError((raw.hitzones ?? []) as readonly GameHitZone[], label);
};

const hitZoneListError = (zones: readonly GameHitZone[], label: string): string | null => {
  const ids = new Set<string>();
  for (const [index, zone] of zones.entries()) {
    const path = `${label}.hitzones[${index}]`;
    const issue = wireRecordError(zone, GAME_NESTED_WIRES.GameHitZone, path, true);
    if (issue) return issue;
    if (!zone.id.trim() || !zone.bone.trim() || !zone.tag.trim()) return path + ' has a blank name';
    if (ids.has(zone.id)) return path + ' duplicates zone ' + zone.id;
    ids.add(zone.id);
    if (zone.shape === 'box') {
      if (!zone.size?.every((v) => v > 0)) return path + '.size must have positive dimensions';
    } else if (zone.radius === undefined) return path + '.radius is required';
    if (zone.shape === 'capsule' && zone.height === undefined) return path + '.height is required';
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
    const stride = GAME_WIRE_LIMITS.crowdBatTexelsPerBone;
    if (Number(raw.width) !== Number(raw.boneCount) * stride)
      return `${label}.width must equal boneCount * ${stride}`;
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

export const gameModelPayloadError = (
  asset: Readonly<Record<string, unknown>>,
  label: string,
): string | null =>
  gameListError(
    asset.clips as readonly unknown[],
    GAME_NESTED_WIRES.GameModelClip,
    `${label}.clips`,
  ) ??
  (Object.hasOwn(asset, 'colliders')
    ? gameCollidersError(asset.colliders, `${label}.colliders`, asset.clips as readonly unknown[])
    : null) ??
  (Object.hasOwn(asset, 'damageState')
    ? wireRecordError(
        asset.damageState,
        GAME_NESTED_WIRES.GameDamageState,
        `${label}.damageState`,
        true,
      )
    : null) ??
  (Object.hasOwn(asset, 'rig') ? gameRigError(asset.rig, `${label}.rig`) : null) ??
  (Object.hasOwn(asset, 'armor')
    ? wireRecordError(asset.armor, GAME_NESTED_WIRES.GameArmor, `${label}.armor`, true)
    : null) ??
  (Object.hasOwn(asset, 'crowd') ? gameCrowdError(asset.crowd, `${label}.crowd`) : null);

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
    const raw = variants[i];
    const vLabel = `${label}.variants[${i}]`;
    const err = wireRecordError(raw, GAME_NESTED_WIRES.GameSoundVariant, vLabel, true);
    if (err !== null || !isWireRecord(raw)) return err;
    const id = String(raw.id);
    if (ids.has(id)) return `${vLabel} duplicates variant id '${id}'`;
    const frames = Number(raw.frames);
    if (frames > GAME_WIRE_LIMITS.soundMaxFrames)
      return `${vLabel}.frames must not exceed ${GAME_WIRE_LIMITS.soundMaxFrames}`;
    if (Math.round(Number(raw.durationSeconds) * GAME_WIRE_LIMITS.soundSampleRate) !== frames)
      return `${vLabel}.durationSeconds must equal frames / ${GAME_WIRE_LIMITS.soundSampleRate}`;
    const playbackErr = bakedPlaybackError(raw.playback, frames, `${vLabel}.playback`);
    if (playbackErr !== null) return playbackErr;
    const playbackKind = String((raw.playback as Readonly<Record<string, unknown>>).kind);
    if (
      raw.stream !== isStreamedSoundVariant(playbackKind, frames, GAME_WIRE_LIMITS.soundSampleRate)
    )
      return `${vLabel}.stream does not match playback/duration streaming policy`;
    if (Object.hasOwn(raw, 'codec') && (codec !== 'wav' || raw.stream !== true))
      return `${vLabel}.codec override is only valid for streamed variants in wav packs`;
    ids.add(id);
  }
  return null;
};

const gameAssetPayloadError = (
  asset: Readonly<Record<string, unknown>>,
  kind: GameAssetKind,
  label: string,
): string | null => {
  if (kind === 'model') return gameModelPayloadError(asset, label);
  if (kind === 'structure') {
    const size = asset.size;
    if (!Array.isArray(size) || size.length !== 3 || !size.every((dim) => isWireWhole(dim, 1)))
      return `${label}.size must be a 3-tuple of positive integers`;
    const error = gameCollidersError(asset.colliders, `${label}.colliders`, []);
    if (error) return error;
    const set = asset.colliders as GameColliderSet;
    return set.profile === 'prop' &&
      !set.hitzones?.length &&
      !set.spaces?.length &&
      set.colliders.every((part) => part.bone === 'root')
      ? null
      : `${label} requires structure root solids`;
  }
  if (kind === 'sprite') {
    return Object.hasOwn(asset, 'nineSlice')
      ? spriteNineSliceError(
          asset.nineSlice,
          { width: Number(asset.width), height: Number(asset.height) },
          `${label}.nineSlice`,
        )
      : null;
  }
  return kind === 'sound' ? gameSoundPayloadError(asset, label) : null;
};

type SoundAssetWire = GameAssetWire & { readonly variants: readonly GameSoundVariant[] };

function gameAssetFilesError(
  asset: Readonly<Record<string, unknown>>,
  label: string,
  atlas: boolean,
) {
  if (asset.kind === 'sprite') {
    if (!asset.image)
      return atlas &&
        Array.isArray(asset.files) &&
        !asset.files.length &&
        !asset.filter &&
        !asset.nineSlice
        ? null
        : label + ' invalid atlas sprite';
    if (!asset.filter) return label + ' missing sprite filter';
  }
  return gameFilesError(asset.files, label + '.files');
}

const gameAtlasError = (value: Readonly<Record<string, unknown>>): string | null => {
  if (Object.hasOwn(value, 'spriteAtlas')) {
    const atlas = value.spriteAtlas;
    const atlasErr =
      wireRecordError(atlas, GAME_SPRITE_ATLAS_WIRE, 'spriteAtlas', true) ??
      (isWireRecord(atlas)
        ? (wireRecordError(atlas.image, GAME_FILE_WIRE, 'spriteAtlas.image', true) ??
          wireRecordError(atlas.manifest, GAME_FILE_WIRE, 'spriteAtlas.manifest', true))
        : null);
    if (atlasErr !== null) return atlasErr;
    if (
      !isWireRecord(atlas) ||
      !isWireRecord(atlas.image) ||
      !isWireRecord(atlas.manifest) ||
      !/^sprites\/atlas(?:_\d+)?\.png$/.test(String(atlas.image.path)) ||
      String(atlas.image.path).slice(0, -4) + '.json' !== atlas.manifest.path
    )
      return 'Invalid spriteAtlas paths';
  }
  return null;
};
function gameSidecarError(
  value: Readonly<Record<string, unknown>>,
  key: 'impacts' | 'uiTokens',
  path: string,
) {
  const file = value[key];
  if (!isWireRecord(file)) return null;
  const error = wireRecordError(file, GAME_FILE_WIRE, key, true);
  if (error) return error;
  if (
    file.path !== path ||
    !/^[0-9a-f]{64}$/.test(String(file.sha256)) ||
    (key === 'uiTokens' && (!file.byteLength || !value.spriteAtlas))
  )
    return 'Invalid ' + key + ' file';
  return null;
}
function validStateEdges(states: ModelStates, codes: Set<number>) {
  const seen = new Set<number>();
  for (const edge of states.transitions) {
    if (
      wireRecordError(
        edge,
        {
          from: wireRequired('index'),
          to: wireRequired('index'),
          duration: wireRequired('nonneg'),
          cues: wireRequired('list'),
        },
        'edge',
        true,
      )
    )
      return false;
    const { from, to, duration, cues } = edge;
    const id = from * 16 + to;
    if (
      !codes.has(from) ||
      !codes.has(to) ||
      from === to ||
      duration > 10 ||
      seen.has(id) ||
      cues.length > 2
    )
      return false;
    seen.add(id);
    const kinds = new Set<string>();
    for (const cue of cues) {
      if (
        wireRecordError(
          cue,
          {
            name: wireRequired('text'),
            kind: wireRequired('enum', ['sound', 'vfx']),
          },
          'cue',
          true,
        ) ||
        kinds.has(cue.kind)
      )
        return false;
      kinds.add(cue.kind);
    }
  }
  return true;
}

export function validSwitchBinding(states: ModelStates | undefined, anchors: unknown) {
  if (!states || states.parts.length) return true;
  if (!Array.isArray(anchors)) return false;
  const lights = anchors.filter((a) => a?.capability?.kind === 'ownership');
  return lights.length === 1 && lights[0]?.capability?.initial === (states.initial === 1);
}

export function validModelStates(value: unknown): value is ModelStates {
  const states = value as ModelStates;
  if (
    wireRecordError(
      states,
      {
        initial: wireRequired('index'),
        parts: wireRequired('list'),
        poses: wireRequired('list'),
        transitions: wireRequired('list'),
      },
      'states',
      true,
    )
  )
    return false;
  const { parts, poses } = states;
  if (parts.length > 16 || poses.length > 16 || states.transitions.length > 240) return false;
  const joints = new Set<string>();
  for (const part of parts) {
    if (
      wireRecordError(
        part,
        {
          joint: wireRequired('text'),
          motion: wireRequired('enum', LEAF_MOTIONS),
        },
        'part',
        true,
      ) ||
      joints.has(part.joint)
    )
      return false;
    joints.add(part.joint);
  }
  const names = new Set<string>(),
    codes = new Set<number>();
  for (const pose of poses) {
    if (
      wireRecordError(
        pose,
        {
          name: wireRequired('text'),
          code: wireRequired('index'),
          values: wireRequired('list'),
        },
        'pose',
        true,
      )
    )
      return false;
    if (
      pose.code > 15 ||
      codes.has(pose.code) ||
      names.has(pose.name) ||
      pose.values.length !== parts.length
    )
      return false;
    if (
      pose.values.some(
        (v, i) =>
          !Number.isFinite(v) || Math.abs(v) > (parts[i]!.motion.startsWith('slide') ? 256 : 180),
      )
    )
      return false;
    codes.add(pose.code);
    names.add(pose.name);
  }
  if (
    !parts.length &&
    (poses.length !== 2 || poses.some(({ code, name }) => name !== ['off', 'on'][code]))
  )
    return false;
  return codes.has(states.initial) && validStateEdges(states, codes);
}

const blockVector = (v: readonly number[], n: number) =>
  Array.isArray(v) && v.length === n && v.every(Number.isFinite);

function validRigidRuns(runs: ModelBlock['runs'], parts: number, meshes: number) {
  if (!Array.isArray(runs) || !runs.length || runs.length > 65535) return false;
  const used = new Set<number>();
  let end = 0,
    mesh = -1,
    primitive = -1;
  for (const run of runs) {
    if (
      !blockVector(run, 5) ||
      !run.every((n: number) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff)
    )
      return false;
    const [m, p, start, count, id] = run;
    if (m !== mesh || p !== primitive) {
      if (m < mesh || (m === mesh && p < primitive)) return false;
      if (mesh !== m) meshes--;
      mesh = m;
      primitive = p;
      end = 0;
    }
    if (start + count > 0xffffffff || start !== end || !count || count % 3 || id > parts)
      return false;
    end += count;
    if (id) used.add(id);
  }
  return meshes === 0 && used.size === parts;
}

function validModelBlock(
  block: ModelBlock,
  assets: readonly { id: string }[],
  states?: ModelStates,
) {
  const edges = states?.transitions ?? [];
  const { mask, boxes, frames, meshes, runs, cues } = block;
  const codes = states?.poses.map((p) => p.code) ?? [0];
  const parts = states?.parts.length ?? 0;
  return (
    Object.keys(block).length === 6 &&
    mask === codes.reduce((m, c) => m | (1 << c), 0) &&
    Array.isArray(frames) &&
    frames.length === parts &&
    frames.every((v) => blockVector(v, 16)) &&
    Array.isArray(meshes) &&
    meshes.every((v) => blockVector(v, 16)) &&
    Array.isArray(boxes) &&
    [1, 2].includes(boxes.length / codes.length) &&
    boxes.every((b) => blockVector(b, 6) && b[0] < b[3] && b[1] < b[4] && b[2] < b[5]) &&
    validRigidRuns(runs, parts, meshes.length) &&
    Array.isArray(cues) &&
    cues.length === edges.length &&
    edges.every((edge, i) => {
      const refs = cues[i];
      return (
        Array.isArray(refs) &&
        refs.length === edge.cues.length &&
        edge.cues.every((c, j) => Number.isInteger(refs[j]) && assets[refs[j]!]?.id === c.name)
      );
    })
  );
}

function stateLinkError(
  assets: readonly {
    id: string;
    kind: string;
    states?: ModelStates;
    block?: ModelBlock;
    loop?: string;
    variants?: GameSoundVariant[];
    colliders?: { spaces?: GameSpace[]; profile?: string };
  }[],
) {
  const bindings = new Map<string, string>();
  for (const asset of assets) {
    if (
      (asset.kind === 'vfx' && asset.loop === 'once') ||
      (asset.kind === 'sound' && asset.variants?.every((v) => v.playback.kind === 'oneshot'))
    )
      bindings.set(asset.id, asset.kind);
  }
  for (const { id, states, colliders, block } of assets) {
    if (states && !validModelStates(states)) return id + ' invalid held pose table';
    for (const edge of states?.transitions ?? []) {
      const cue = edge.cues.find((c) => bindings.get(c.name) !== c.kind);
      if (cue) {
        const pose = (code: number) => states!.poses.find((p) => p.code === code)!.name;
        return `${id} ${pose(edge.from)} -> ${pose(edge.to)}: unresolved one-shot ${cue.kind} ${cue.name}`;
      }
    }
    const required = !!states || colliders?.profile === 'block';
    if (required !== !!block || (block && !validModelBlock(block, assets, states)))
      return id + ' invalid block definition';
    if (
      colliders?.spaces?.some(
        (s) => s.state !== undefined && !states?.poses.some((p) => p.name === s.state),
      )
    )
      return id + ' unknown access state';
  }
  return null;
}

/** Resolve authored cue names once against the same namespaces as actor playback. */
export function motionDependency(assets: readonly { id: string }[], kind: string, name: string) {
  const ids =
    kind === 'vfx'
      ? [name, 'vfx.' + name]
      : name.includes('.')
        ? [name]
        : [name, 'sound.' + name, 'sfx.' + name];
  const matches = assets.filter((a) => ids.includes(a.id));
  if (matches.length !== 1) throw new Error('Missing or ambiguous motion dependency ' + name);
  return matches[0]!.id;
}
const motionWire = {
  id: wireRequired('text'),
  file: wireRequired('record'),
  models: wireRequired('list'),
  clips: wireRequired('list'),
  sounds: wireRequired('list'),
  effects: wireRequired('list'),
};
function motionError(
  sets: unknown,
  assets: GameAssetWire[],
  reserved: Set<unknown>,
  shared: GameFileWire[] = [],
) {
  if (sets === undefined) return null;
  if (!Array.isArray(sets) || !sets.length) return 'Invalid motion sets';
  for (const f of [...assets.flatMap((a) => a.files), ...shared])
    reserved.add(f.path.toLowerCase());
  const kinds = new Map(assets.map((a) => [a.id, a.kind]));
  for (const m of sets as GameMotionSet[]) {
    if (
      wireRecordError(m, motionWire, 'motion', true) ||
      wireRecordError(m.file, GAME_FILE_WIRE, 'motion.file', true) ||
      gameListError(m.clips, GAME_NESTED_WIRES.GameModelClip, 'motion.clips')
    )
      return 'Invalid motion record';
    const { path, byteLength, sha256 } = m.file;
    if (
      !/^[a-z][a-z0-9_]{0,63}$/u.test(m.id) ||
      path !== 'motions/' + m.id + '.glb' ||
      reserved.has(path) ||
      !byteLength ||
      byteLength > 512 * 1024 ||
      !/^[a-f0-9]{64}$/u.test(sha256)
    )
      return 'Invalid motion file';
    reserved.add(path);
    if (
      !m.models.length ||
      !m.clips.length ||
      new Set(m.clips.map((c) => c.name)).size !== m.clips.length
    )
      return 'Invalid motion owners';
    for (const [ids, kind] of [
      [m.models, 'model'],
      [m.sounds, 'sound'],
      [m.effects, 'vfx'],
    ] as const) {
      if (new Set(ids).size !== ids.length || ids.some((id) => kinds.get(id) !== kind))
        return 'Invalid motion dependency';
    }
  }
  return null;
}
const gameAssetsWireError = (value: unknown, soundAssets: number[]): string | null => {
  const error = wireRecordError(value, GAME_ASSETS_WIRE, 'manifest', true);
  if (error !== null || !isWireRecord(value)) return error;
  if (Object.hasOwn(value, 'sharedTextures')) {
    const shared = gameFilesError(value.sharedTextures, 'sharedTextures');
    if (shared !== null) return shared;
  }
  const atlasError =
    gameSidecarError(value, 'impacts', 'impacts.json') ??
    gameSidecarError(value, 'uiTokens', 'ui/tokens.json') ??
    gameAtlasError(value);
  if (atlasError) return atlasError;
  const reserved = new Set([value.impacts, value.uiTokens].filter(isWireRecord).map((f) => f.path));
  const claimed = (file: GameFileWire) => reserved.has(file.path.toLowerCase());
  if ((value.sharedTextures as GameFileWire[] | undefined)?.some(claimed))
    return 'Conflicting sidecar file';
  const assets = value.assets;
  if (!Array.isArray(assets) || assets.length === 0) return 'manifest.assets must be non-empty';
  const ids = new Set<string>();
  for (let i = 0; i < assets.length; i += 1) {
    const asset: unknown = assets[i];
    const label = `assets[${i}]`;
    if (!isWireRecord(asset) || !isGameAssetKind(asset.kind))
      return `${label}.kind is not a known asset kind`;
    const kind = asset.kind;
    const assetErr =
      wireRecordError(asset, GAME_ASSET_WIRES[kind], label, true) ??
      gameAssetFilesError(asset, label, !!value.spriteAtlas) ??
      gameAssetPayloadError(asset, kind, label);
    if (assetErr !== null) return assetErr;
    if (reserved.size && (asset.files as GameFileWire[]).some(claimed))
      return 'Conflicting sidecar file';
    const id = String(asset.id);
    if (ids.has(id)) return `${label} duplicates asset id '${id}'`;
    ids.add(id);
    if (kind === 'sound') soundAssets.push(i);
  }
  return (
    motionError(
      value.motions,
      assets,
      reserved,
      value.sharedTextures as GameFileWire[] | undefined,
    ) ?? stateLinkError(assets)
  );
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
