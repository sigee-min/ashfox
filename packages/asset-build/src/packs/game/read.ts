import { readPlayback } from '../../bundle/audio';
import { nineSliceFits, readNineSliceMargins } from '../../bundle/delivery/sprite';
import { STREAM_MIN_SECONDS, type GameAssetManifest } from './contract';
import {
  VFX_ASSET_FIELDS,
  WORLD_ASSET_FIELDS,
  fail,
  finite,
  validateRequiredExtensions,
  validateVfxAsset,
  validateWorldAsset,
} from './readKinds';
import { safeRelative } from '../../shared/path';
import { hasExactContractKeys, isClosedContractRecord } from '@ashfox/internal-contracts';

export const readClosedRecord = (
  value: unknown,
  keys: readonly string[],
  onFail: (message: string) => never,
): Readonly<Record<string, unknown>> => {
  if (!isClosedContractRecord(value)) return onFail('Expected record');
  if (!hasExactContractKeys(value, new Set(keys))) onFail('Unexpected fields');
  return value;
};

const record = (v: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> =>
  readClosedRecord(v, keys, fail);

const readAssetFilePaths = (rawFiles: unknown, allPaths: Set<string>): Map<string, number> => {
  if (!Array.isArray(rawFiles) || !rawFiles.length || rawFiles.length > 8192)
    return fail('Invalid files');
  const paths = new Map<string, number>();
  for (const rawFile of rawFiles) {
    const f = record(rawFile, ['path', 'sha256', 'byteLength']);
    if (
      typeof f.path !== 'string' ||
      !safeRelative(f.path) ||
      f.path === 'assets.json' ||
      allPaths.has(f.path.toLowerCase()) ||
      typeof f.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(f.sha256) ||
      !Number.isSafeInteger(f.byteLength) ||
      (f.byteLength as number) < 0
    )
      return fail('Invalid file record');
    paths.set(f.path, f.byteLength as number);
    allPaths.add(f.path.toLowerCase());
  }
  return paths;
};

const isNonNegativeInt = (v: unknown): boolean =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

const validateVec3Tuple = (v: unknown): void => {
  if (
    !Array.isArray(v) ||
    v.length !== 3 ||
    v.some((n) => typeof n !== 'number' || !Number.isFinite(n))
  ) {
    fail('Invalid collider vector');
  }
};

const collectOptionalKeys = (
  item: Record<string, unknown>,
  base: readonly string[],
  optional: readonly string[],
): string[] => {
  const keys = [...base];
  for (const opt of optional) {
    if (opt in item) keys.push(opt);
  }
  return keys;
};

const validateHitZoneShapeFields = (hz: Readonly<Record<string, unknown>>): void => {
  for (const field of ['size', 'min', 'max']) {
    if (field in hz) validateVec3Tuple(hz[field]);
  }
  for (const scalar of ['radius', 'height']) {
    if (scalar in hz && !finite(hz[scalar], true)) fail(`Invalid hitzone ${scalar}`);
  }
};

const validateHitZone = (item: unknown): void => {
  if (!isClosedContractRecord(item)) return fail('Invalid hitzone item');
  const keys = collectOptionalKeys(
    item,
    ['id', 'bone', 'shape', 'multiplier', 'tag', 'center', 'localCenter'],
    ['size', 'min', 'max', 'radius', 'height'],
  );
  const hz = record(item, keys);
  if (typeof hz.id !== 'string' || !hz.id || typeof hz.bone !== 'string' || !hz.bone)
    fail('Invalid hitzone identifiers');
  if (!['box', 'capsule', 'sphere'].includes(String(hz.shape)) || !finite(hz.multiplier, true))
    fail('Invalid hitzone shape or multiplier');
  if (typeof hz.tag !== 'string' || !hz.tag) fail('Invalid hitzone tag');
  validateVec3Tuple(hz.center);
  validateVec3Tuple(hz.localCenter);
  validateHitZoneShapeFields(hz);
};

const validateColliderItem = (item: unknown): void => {
  if (!isClosedContractRecord(item) || !('shape' in item)) fail('Invalid collider item');
  const shape = (item as { readonly shape: unknown }).shape;
  if (shape === 'capsule') {
    const c = record(item, ['shape', 'axis', 'center', 'radius', 'height']);
    validateVec3Tuple(c.center);
    if (c.axis !== 'y' || !finite(c.radius, true) || !finite(c.height, true))
      fail('Invalid capsule collider');
    return;
  }
  if (shape === 'box') {
    const b = record(item, ['shape', 'center', 'size', 'min', 'max']);
    for (const k of ['center', 'size', 'min', 'max']) validateVec3Tuple(b[k]);
    return;
  }
  fail('Unknown collider shape');
};

const validateModelColliders = (raw: unknown): void => {
  const hasHz = isClosedContractRecord(raw) && 'hitzones' in raw;
  const col = record(
    raw,
    hasHz ? ['profile', 'aabb', 'colliders', 'hitzones'] : ['profile', 'aabb', 'colliders'],
  );
  if (!['creature', 'prop', 'block'].includes(String(col.profile)))
    fail('Invalid collider profile');
  const aabb = record(col.aabb, ['min', 'max']);
  validateVec3Tuple(aabb.min);
  validateVec3Tuple(aabb.max);
  if (!Array.isArray(col.colliders)) fail('Invalid colliders array');
  for (const item of col.colliders as unknown[]) validateColliderItem(item);
  if (!hasHz) return;
  if (!Array.isArray(col.hitzones)) fail('Invalid hitzones array');
  for (const hz of col.hitzones as unknown[]) validateHitZone(hz);
};

const validateDamageState = (raw: unknown): void => {
  if (!isClosedContractRecord(raw)) return fail('Invalid damageState');
  const keys = ['state'];
  if ('baseId' in raw) keys.push('baseId');
  if ('breakVfx' in raw) keys.push('breakVfx');
  if ('breakSound' in raw) keys.push('breakSound');
  if ('variants' in raw) keys.push('variants');
  const ds = record(raw, keys);
  if (!['intact', 'damaged', 'destroyed'].includes(String(ds.state)))
    fail('Invalid damageState.state');
};

const validateCrowdClip = (raw: unknown): void => {
  const c = record(raw, ['id', 'startRow', 'frameCount', 'durationSeconds', 'loop']);
  const validIds =
    isNonNegativeInt(c.id) &&
    isNonNegativeInt(c.startRow) &&
    Number.isSafeInteger(c.frameCount) &&
    (c.frameCount as number) >= 1;
  if (!validIds || !finite(c.durationSeconds, false)) fail('Invalid crowd clip');
  if (!['once', 'loop', 'hold_on_last_frame'].includes(String(c.loop)))
    fail('Invalid crowd clip loop');
};

const validateNormalScale = (raw: unknown): void => {
  if (!Array.isArray(raw) || raw.length !== 3 || raw.some((v) => !finite(v, false))) {
    fail('Invalid crowd normalScale');
  }
};

const validateModelCrowd = (
  raw: unknown,
  reference: (path: unknown, extension: string) => void,
): void => {
  const keys = [
    'texture',
    'meta',
    'boneCount',
    'texelsPerBone',
    'width',
    'height',
    'fps',
    'format',
    'clips',
  ];
  if (isClosedContractRecord(raw) && 'normalScale' in raw) keys.push('normalScale');
  const c = record(raw, keys);
  reference(c.texture, '.bat.bin');
  reference(c.meta, '.bat.json');
  const validDims =
    Number.isSafeInteger(c.boneCount) &&
    finite(c.boneCount, true) &&
    c.texelsPerBone === 3 &&
    c.width === (c.boneCount as number) * 3 &&
    Number.isSafeInteger(c.height) &&
    finite(c.height, true) &&
    Number.isSafeInteger(c.fps) &&
    (c.fps as number) >= 1 &&
    (c.fps as number) <= 120;
  if (!validDims || c.format !== 'rgba16f' || !isClosedContractRecord(c.clips)) {
    fail('Invalid crowd metadata');
  }
  if ('normalScale' in c) validateNormalScale(c.normalScale);
  for (const clip of Object.values(c.clips as Record<string, unknown>)) validateCrowdClip(clip);
};

const validateModelRig = (raw: unknown): void => {
  const rig = record(raw, ['contract', 'slots']);
  if (typeof rig.contract !== 'string' || !rig.contract || !Array.isArray(rig.slots)) {
    fail('Invalid rig metadata');
  }
  const seen = new Set<string>();
  for (const slot of rig.slots as unknown[]) {
    if (typeof slot !== 'string' || !slot || seen.has(slot)) {
      fail('Invalid rig slot');
    } else {
      seen.add(slot);
    }
  }
};

const validateModelArmor = (raw: unknown): void => {
  if (!isClosedContractRecord(raw)) return fail('Invalid armor metadata');
  const keys = ['rig', 'slot', 'clearanceU'];
  if ('setId' in raw) keys.push('setId');
  const armor = record(raw, keys);
  if (typeof armor.rig !== 'string' || !armor.rig || typeof armor.slot !== 'string' || !armor.slot)
    fail('Invalid armor rig or slot');
  if (!finite(armor.clearanceU, true)) fail('Invalid armor clearanceU');
  if ('setId' in armor && (typeof armor.setId !== 'string' || !armor.setId))
    fail('Invalid armor setId');
};

const validateModelAsset = (
  a: Record<string, unknown>,
  reference: (path: unknown, extension: string) => void,
): void => {
  reference(a.model, '.glb');
  if (a.coordinateSystem !== 'gltf2' || !finite(a.unitsPerMeter, true) || !Array.isArray(a.clips))
    fail('Invalid model metadata');
  validateRequiredExtensions(a.requiredExtensions);
  for (const rawClip of a.clips as unknown[]) {
    const clip = record(rawClip, ['name', 'durationSeconds']);
    if (typeof clip.name !== 'string' || !clip.name || !finite(clip.durationSeconds, false))
      fail('Invalid animation clip');
  }
  if ('colliders' in a) validateModelColliders(a.colliders);
  if ('damageState' in a) validateDamageState(a.damageState);
  if ('rig' in a) validateModelRig(a.rig);
  if ('armor' in a) validateModelArmor(a.armor);
  if ('crowd' in a) validateModelCrowd(a.crowd, reference);
};

const validateStructureAsset = (
  a: Record<string, unknown>,
  reference: (path: unknown, extension: string) => void,
): void => {
  reference(a.model, '.glb');
  reference(a.meta, '.structure.json');
  validateRequiredExtensions(a.requiredExtensions);
  if (
    a.coordinateSystem !== 'gltf2' ||
    a.unitsPerBlock !== 1 ||
    !Array.isArray(a.size) ||
    a.size.length !== 3 ||
    a.size.some((dim) => !Number.isSafeInteger(dim) || (dim as number) < 1) ||
    !isNonNegativeInt(a.zoneCount) ||
    !isNonNegativeInt(a.lightCount) ||
    !isNonNegativeInt(a.interactableCount)
  ) {
    fail('Invalid structure metadata');
  }
};

const BASE_VARIANT_KEYS = [
  'id',
  'file',
  'durationSeconds',
  'sampleRate',
  'channels',
  'frames',
  'playback',
  'stream',
] as const;

/** Single authority for the memory/streaming split of game-pack sound variants. */
export const isStreamedVariant = (
  playbackKind: string,
  frames: number,
  sampleRate: number,
): boolean => playbackKind === 'loop' || frames >= STREAM_MIN_SECONDS * sampleRate;

/** Validate stream/codec delivery fields and return the variant's effective codec. */
const readVariantDelivery = (
  v: Readonly<Record<string, unknown>>,
  playbackKind: string,
  codec: string,
): string => {
  if (v.stream !== isStreamedVariant(playbackKind, v.frames as number, 48000))
    fail('Invalid sound variant stream flag');
  if (!('codec' in v)) return codec;
  if (v.codec !== 'ogg' || codec !== 'wav' || v.stream !== true)
    fail('Invalid sound variant codec override');
  return 'ogg';
};

const validateSoundVariant = (
  rawVariant: unknown,
  codec: string,
  variants: Set<string>,
  reference: (path: unknown, extension: string) => void,
  fileBytes: ReadonlyMap<string, number>,
): void => {
  const raw = isClosedContractRecord(rawVariant) ? rawVariant : {};
  const v = record(rawVariant, [...BASE_VARIANT_KEYS, ...('codec' in raw ? ['codec'] : [])]);
  if (
    typeof v.id !== 'string' ||
    !v.id ||
    variants.has(v.id) ||
    !finite(v.durationSeconds, true) ||
    !Number.isSafeInteger(v.frames) ||
    (v.frames as number) < 2400 ||
    (v.frames as number) > 1440000 ||
    v.durationSeconds !== (v.frames as number) / 48000 ||
    v.sampleRate !== 48000 ||
    (v.channels !== 1 && v.channels !== 2)
  ) {
    fail('Invalid sound variant');
  }
  const playback = readPlayback(v.playback, v.frames as number);
  const effectiveCodec = readVariantDelivery(v, playback.kind, codec);
  if (effectiveCodec === 'wav') {
    const byteLength = typeof v.file === 'string' ? fileBytes.get(v.file) : undefined;
    if (byteLength !== 44 + (v.frames as number) * 2 * (v.channels as number)) {
      fail('WAV frame count mismatch');
    }
  }
  variants.add(v.id as string);
  reference(v.file, '.' + effectiveCodec);
};

const validateSoundAsset = (
  a: Record<string, unknown>,
  reference: (path: unknown, extension: string) => void,
  fileBytes: ReadonlyMap<string, number>,
): void => {
  const codec = String(a.codec);
  if (!['wav', 'ogg'].includes(codec) || !Array.isArray(a.variants) || !a.variants.length) {
    fail('Invalid audio metadata');
  }
  const variants = new Set<string>();
  for (const rawVariant of a.variants as unknown[]) {
    validateSoundVariant(rawVariant, codec, variants, reference, fileBytes);
  }
};

const fieldsForAssetKind = (raw: Readonly<Record<string, unknown>>): readonly string[] => {
  const { kind } = raw;
  const present = (keys: readonly string[]): string[] => keys.filter((key) => key in raw);
  if (kind === 'model')
    return [
      ...['model', 'coordinateSystem', 'unitsPerMeter', 'clips', 'requiredExtensions'],
      ...present(['colliders', 'damageState', 'rig', 'armor', 'crowd']),
    ];
  if (kind === 'structure')
    return [
      'model',
      'meta',
      'coordinateSystem',
      'unitsPerBlock',
      'requiredExtensions',
      'size',
      'zoneCount',
      'lightCount',
      'interactableCount',
    ];
  if (kind === 'sprite')
    return ['image', 'width', 'height', 'pixelsPerUnit', 'filter', ...present(['nineSlice'])];
  if (kind === 'sound') return ['codec', 'variants'];
  if (kind === 'vfx') return VFX_ASSET_FIELDS;
  if (kind === 'world') return WORLD_ASSET_FIELDS;
  return fail('Unknown kind');
};

const validateSpriteAsset = (
  a: Record<string, unknown>,
  reference: (path: unknown, extension: string) => void,
): void => {
  reference(a.image, '.png');
  if (
    !Number.isSafeInteger(a.width) ||
    !finite(a.width, true) ||
    !Number.isSafeInteger(a.height) ||
    !finite(a.height, true) ||
    !finite(a.pixelsPerUnit, true) ||
    !['nearest', 'linear'].includes(String(a.filter))
  )
    fail('Invalid sprite metadata');
  if (a.nineSlice === undefined) return;
  const margins = readNineSliceMargins(a.nineSlice);
  if (!margins || !nineSliceFits(margins, Number(a.width), Number(a.height)))
    fail('Invalid sprite nineSlice margins');
};

const validateManifestAsset = (raw: unknown, ids: Set<string>, allPaths: Set<string>): void => {
  if (!isClosedContractRecord(raw) || !('kind' in raw)) return fail('Invalid kind');
  const a = record(raw, ['id', 'kind', 'files', ...fieldsForAssetKind(raw)]);
  if (typeof a.id !== 'string' || !/^[a-z][a-z0-9_.:/-]{0,127}$/.test(a.id) || ids.has(a.id))
    return fail('Invalid or duplicate ID');
  ids.add(a.id);
  const paths = readAssetFilePaths(a.files, allPaths);
  const referenced: string[] = [];
  const reference = (filePath: unknown, extension: string): void => {
    if (typeof filePath !== 'string' || !paths.has(filePath) || !filePath.endsWith(extension))
      return fail('Missing typed file reference');
    referenced.push(filePath);
  };
  if (a.kind === 'model') validateModelAsset(a, reference);
  else if (a.kind === 'structure') validateStructureAsset(a, reference);
  else if (a.kind === 'sprite') validateSpriteAsset(a, reference);
  else if (a.kind === 'vfx') validateVfxAsset(a, reference);
  else if (a.kind === 'world') validateWorldAsset(a, reference, paths);
  else validateSoundAsset(a, reference, paths);
  if (referenced.length !== paths.size || new Set(referenced).size !== paths.size)
    fail('Incomplete file references');
};

const validateFileEntry = (
  rawFile: unknown,
  allPaths: Set<string>,
  isValidPath: (filePath: string) => boolean,
  label: string,
): void => {
  const f = record(rawFile, ['path', 'sha256', 'byteLength']);
  const p = f.path;
  if (
    typeof p !== 'string' ||
    !safeRelative(p) ||
    !isValidPath(p) ||
    allPaths.has(p.toLowerCase()) ||
    typeof f.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(f.sha256) ||
    !Number.isSafeInteger(f.byteLength) ||
    (f.byteLength as number) < 0
  ) {
    return fail(label);
  }
  allPaths.add(p.toLowerCase());
};

const isSharedTexPath = (p: string) =>
  (p.startsWith('textures/') || p.startsWith('shared/')) && p.endsWith('.png');

const validateSharedTextures = (raw: unknown, allPaths: Set<string>): void => {
  if (!Array.isArray(raw) || !raw.length || raw.length > 8192)
    return fail('Invalid sharedTextures');
  for (const item of raw as unknown[]) {
    validateFileEntry(item, allPaths, isSharedTexPath, 'Invalid shared texture record');
  }
};

const validateSpriteAtlas = (raw: unknown, allPaths: Set<string>): void => {
  const atlas = record(raw, ['image', 'manifest']);
  const isImg = (p: string) => /^sprites\/atlas(?:_\d+)?\.png$/.test(p);
  const isManifest = (p: string) => /^sprites\/atlas(?:_\d+)?\.json$/.test(p);
  validateFileEntry(atlas.image, allPaths, isImg, 'Invalid spriteAtlas image record');
  validateFileEntry(atlas.manifest, allPaths, isManifest, 'Invalid spriteAtlas manifest record');
};

/** Validate the generated runtime contract before consuming file references. */
export const readGameAssetManifest = (value: unknown): GameAssetManifest => {
  const isRec = isClosedContractRecord(value);
  const hasShared = isRec && 'sharedTextures' in value;
  const hasSpriteAtlas = isRec && 'spriteAtlas' in value;
  const keys = ['format', 'version', 'assets'];
  if (hasShared) keys.push('sharedTextures');
  if (hasSpriteAtlas) keys.push('spriteAtlas');
  const r = record(value, keys);
  if (
    r.format !== 'ashfox-game-assets' ||
    r.version !== 1 ||
    !Array.isArray(r.assets) ||
    !r.assets.length
  )
    return fail('Invalid format or assets');
  const ids = new Set<string>(),
    allPaths = new Set<string>();
  for (const raw of r.assets) validateManifestAsset(raw, ids, allPaths);
  if (hasShared) validateSharedTextures(r.sharedTextures, allPaths);
  if (hasSpriteAtlas) validateSpriteAtlas(r.spriteAtlas, allPaths);
  return value as GameAssetManifest;
};
