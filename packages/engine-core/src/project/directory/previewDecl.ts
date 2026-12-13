import {
  LOOK_PRESET_IDS,
  type LookPresetId,
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../../packages/library/sdk/spec/look';
import {
  type CameraOverrides,
  type ResolvedCamera,
} from '../../../../../packages/library/sdk/spec/camera';
import type { ProgramToken } from '../program/syntax/lex';
import type { AshfoxNamedBlock } from '../program/syntax/blockAst';
import { ashfoxScalarExprValue } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import { expectTok, failDecl, readScalarToken } from './declTokens';
import { assertNewCameraBlock, lowerCameraFromBlock, parseCameraTokens } from './cameraDecl';
import { formatDidYouMean } from '../source/suggest';
import { validateModelBuildPreview } from './buildPreview';
import {
  isWorldTimeStage,
  type WorldTimeStage,
} from '../../../../../packages/library/sdk/spec/timeStages';

import type { LanguageUnit } from '@ashfox/internal-contracts';

export type DeclaredAssetKind = Exclude<LanguageUnit, 'module'>;

export interface DeclaredPreviewSpec {
  readonly name: string;
  readonly kind?: 'still' | 'gif';
  readonly width?: number;
  readonly height?: number;
  readonly camera?: (typeof PREVIEW_ENUMS.camera)[number];
  readonly azimuth?: number;
  readonly elevation?: number;
  readonly zoom?: number;
  readonly look?: LookPresetId;
  readonly background?: 'environment' | 'transparent' | 'checker' | 'light' | 'dark';
  readonly sheet?: 'turnaround' | 'inspect' | 'exterior' | 'cutaway' | 'interior' | 'flipbook';
  readonly mode?: 'motion' | 'turntable' | 'build';
  readonly clip?: string;
  readonly time?: number;
  readonly fps?: number;
  readonly duration?: number;
  readonly wireframe?: boolean;
  readonly skeleton?: boolean;
  readonly textures?: boolean;
  readonly texture?: string;
  readonly scale?: number;
  readonly stage?: 'final' | 'silhouette' | 'shade' | 'grain' | WorldTimeStage;
  readonly variant?: string;
  readonly cutaway?: number;
  readonly position?: readonly [number, number, number];
  readonly target?: readonly [number, number, number];
  readonly resolvedCamera?: ResolvedCamera;
  readonly quality?: LookQualityTier;
  readonly weather?: 'clear' | 'rain' | 'snowstorm' | 'ashfall';
  readonly wetness?: number;
  readonly rain?: number;
}

export interface RawDeclaredPreview {
  readonly name: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly fieldSpans?: Readonly<Record<string, SourceSpan>>;
  readonly camera?: CameraOverrides;
}

const SPRITE_PREVIEW_STAGES = ['final', 'silhouette', 'shade', 'grain'] as const;

const PREVIEW_ENUMS = {
  kind: ['still', 'gif'],
  camera: ['perspective', 'native', 'front', 'back', 'left', 'right', 'top', 'bottom'],
  look: LOOK_PRESET_IDS,
  background: ['environment', 'transparent', 'checker', 'light', 'dark'],
  sheet: ['turnaround', 'inspect', 'exterior', 'cutaway', 'interior', 'flipbook'],
  mode: ['motion', 'turntable', 'build'],
  quality: Object.keys(LOOK_QUALITY_TIERS),
  weather: ['clear', 'rain', 'snowstorm', 'ashfall'],
} as const;

const PREVIEW_NUMERIC_RANGES: Readonly<Record<string, readonly [number, number, boolean]>> = {
  width: [16, 2048, true],
  height: [16, 2048, true],
  azimuth: [-360, 360, false],
  elevation: [-89, 89, false],
  zoom: [0.1, 10, false],
  time: [0, 60, false],
  fps: [1, 30, true],
  duration: [0.01, 30, false],
  scale: [1, 32, true],
  cutaway: [1, 64, true],
  wetness: [0, 1, false],
  rain: [0, 1, false],
};

/** World-only weather keys; any other asset kind fails closed. */
const WORLD_WEATHER_KEYS = new Set(['weather', 'wetness', 'rain']);

const MODEL_STRUCTURE_PREVIEW_KEYS = new Set([
  'camera',
  'azimuth',
  'elevation',
  'zoom',
  'clip',
  'time',
  'wireframe',
  'skeleton',
  'textures',
  'texture',
  'mode',
]);

const KNOWN_PREVIEW_KEYS = new Set([
  'kind',
  'width',
  'height',
  'camera',
  'azimuth',
  'elevation',
  'zoom',
  'look',
  'quality',
  'background',
  'sheet',
  'mode',
  'clip',
  'time',
  'fps',
  'duration',
  'wireframe',
  'skeleton',
  'textures',
  'texture',
  'scale',
  'stage',
  'variant',
  'cutaway',
  'position',
  'target',
  ...WORLD_WEATHER_KEYS,
]);

const assertPreviewKey = (key: string, file: string, span?: SourceSpan): void => {
  if (key === 'fov') failDecl(file, 'preview fov is removed; use camera { fov = … }', span);
};

const assertNewPreviewField = (
  properties: Readonly<Record<string, unknown>>,
  key: string,
  file: string,
  span: SourceSpan,
): void => {
  assertPreviewKey(key, file, span);
  if (Object.hasOwn(properties, key)) failDecl(file, `Duplicate preview field "${key}"`, span);
};

/** Parses a `preview [name] { ... }` token sequence into raw preview properties. */
export const parsePreviewTokens = (
  tokens: readonly ProgramToken[],
  startIndex: number,
  file: string,
): { readonly preview: RawDeclaredPreview; readonly nextIndex: number } => {
  let i = startIndex;
  let name = 'default';
  if (tokens[i]?.value !== '{') {
    const nameTok = tokens[i];
    if (nameTok?.kind !== 'identifier') failDecl(file, 'Expected preview view name or "{"');
    name = nameTok.value;
    i += 1;
  }
  i = expectTok(tokens, i, '{', file);
  const properties: Record<string, unknown> = {};
  const fieldSpans: Record<string, SourceSpan> = Object.create(null);
  let camera: CameraOverrides | undefined;
  while (tokens[i] && tokens[i]!.value !== '}') {
    const keyTok = tokens[i];
    if (keyTok?.kind !== 'identifier') failDecl(file, 'Expected preview field name');
    if (keyTok.value === 'camera' && tokens[i + 1]?.value === '{') {
      assertNewCameraBlock(camera, file, keyTok.span);
      const nested = parseCameraTokens(tokens, i + 1, file);
      camera = nested.camera;
      i = nested.nextIndex;
      continue;
    }
    assertNewPreviewField(properties, keyTok.value, file, keyTok.span);
    i = expectTok(tokens, i + 1, '=', file);
    const scalar = readScalarToken(tokens, i, file);
    properties[keyTok.value] = scalar.value;
    i = expectTok(tokens, scalar.nextIndex, ';', file);
    fieldSpans[keyTok.value] = { start: keyTok.span.start, end: tokens[i - 1]!.span.end };
  }
  i = expectTok(tokens, i, '}', file);
  fieldSpans[''] = { start: tokens[startIndex]!.span.start, end: tokens[i - 1]!.span.end };
  return { preview: { name, properties, fieldSpans, ...(camera ? { camera } : {}) }, nextIndex: i };
};

const validatePreviewValue = (
  key: string,
  val: unknown,
  file: string,
  span?: SourceSpan,
): unknown => {
  if (key in PREVIEW_ENUMS) {
    const allowed = PREVIEW_ENUMS[key as keyof typeof PREVIEW_ENUMS] as readonly string[];
    if (typeof val !== 'string' || !allowed.includes(val)) {
      failDecl(file, `Invalid ${key} "${String(val)}"`, span);
    }
    return val;
  }
  if (key in PREVIEW_NUMERIC_RANGES) {
    const [min, max, isInt] = PREVIEW_NUMERIC_RANGES[key]!;
    const ok =
      typeof val === 'number' &&
      Number.isFinite(val) &&
      val >= min &&
      val <= max &&
      (!isInt || Number.isInteger(val));
    if (!ok) failDecl(file, `Preview field ${key} out of range`, span);
    return val;
  }
  if (['wireframe', 'skeleton', 'textures'].includes(key)) {
    if (typeof val !== 'boolean') failDecl(file, `Preview field ${key} must be boolean`, span);
    return val;
  }
  if (typeof val !== 'string' || !val.length) {
    failDecl(file, `Preview field ${key} must be nonempty string`, span);
  }
  return val;
};

const VIEW_CAMERA_KEYS = new Set(['camera', 'azimuth', 'elevation', 'zoom']);

const isAuxiliaryPreviewAllowed = (kind: DeclaredAssetKind, key: string): boolean => {
  if (kind === 'vfx') return VIEW_CAMERA_KEYS.has(key) || key === 'time';
  if (kind === 'world') return VIEW_CAMERA_KEYS.has(key);
  return false;
};

const isVec3Value = (val: unknown): val is readonly [number, number, number] =>
  Array.isArray(val) &&
  val.length === 3 &&
  val.every((entry) => typeof entry === 'number' && Number.isFinite(entry));

const validateStageValue = (
  kind: DeclaredAssetKind,
  val: unknown,
  file: string,
  span?: SourceSpan,
): string => {
  if (kind === 'sprite') {
    if (typeof val !== 'string' || !(SPRITE_PREVIEW_STAGES as readonly string[]).includes(val)) {
      failDecl(file, `Invalid stage "${String(val)}"`, span);
    }
    return val;
  }
  if (kind === 'world') {
    if (!isWorldTimeStage(val)) {
      failDecl(file, `Invalid stage "${String(val)}"`, span);
    }
    return val;
  }
  failDecl(file, 'stage requires sprite or world asset', span);
};

const validateWorldCameraKey = (
  kind: DeclaredAssetKind,
  key: 'position' | 'target',
  val: unknown,
  file: string,
  span?: SourceSpan,
): unknown => {
  if (kind !== 'world') failDecl(file, `${key} requires world asset`, span);
  if (!isVec3Value(val)) failDecl(file, `Preview field ${key} must be a 3-number tuple`, span);
  return val;
};

const assertPreviewDomain = (
  kind: DeclaredAssetKind,
  key: string,
  file: string,
  span?: SourceSpan,
): void => {
  if ((key === 'look' || key === 'quality') && (kind === 'sprite' || kind === 'sound'))
    failDecl(file, `${key} requires a 3D asset`, span);
  if (WORLD_WEATHER_KEYS.has(key) && kind !== 'world') {
    failDecl(file, `${key} requires world asset`, span);
  }
  if (
    MODEL_STRUCTURE_PREVIEW_KEYS.has(key) &&
    kind !== 'model' &&
    kind !== 'structure' &&
    !isAuxiliaryPreviewAllowed(kind, key)
  ) {
    failDecl(file, `${key} requires model or structure asset`, span);
  }
};

const validatePreviewField = (
  kind: DeclaredAssetKind,
  key: string,
  val: unknown,
  file: string,
  span?: SourceSpan,
): unknown => {
  assertPreviewKey(key, file, span);
  if (!KNOWN_PREVIEW_KEYS.has(key)) {
    failDecl(
      file,
      `Unknown preview field "${key}"${formatDidYouMean(key, [...KNOWN_PREVIEW_KEYS])}`,
      span,
    );
  }
  if (key === 'cutaway' && kind !== 'structure')
    failDecl(file, 'cutaway requires structure asset', span);
  if (key === 'stage') return validateStageValue(kind, val, file, span);
  if (key === 'scale' && kind !== 'sprite') failDecl(file, 'scale requires sprite asset', span);
  if (key === 'variant' && kind !== 'sound') failDecl(file, 'variant requires sound asset', span);
  if (key === 'position' || key === 'target') {
    return validateWorldCameraKey(kind, key, val, file, span);
  }
  assertPreviewDomain(kind, key, file, span);
  return validatePreviewValue(key, val, file, span);
};

type MutablePreview = {
  -readonly [K in keyof DeclaredPreviewSpec]: DeclaredPreviewSpec[K];
};

const WORLD_SUPPORTED_CAMERAS = new Set(['perspective', 'top', 'front', 'back', 'left', 'right']);
const WORLD_SUPPORTED_BACKGROUNDS = new Set(['environment', 'transparent']);

const assertWorldPreviewSpec = (out: DeclaredPreviewSpec, file: string): void => {
  if (out.sheet !== undefined)
    failDecl(file, `world preview does not support sheet = "${out.sheet}"`);
  if (out.fps !== undefined || out.duration !== undefined)
    failDecl(file, 'world preview does not support fps or duration');
  if (out.background !== undefined && !WORLD_SUPPORTED_BACKGROUNDS.has(out.background))
    failDecl(file, `world preview does not support background = "${out.background}"`);
  if (out.camera !== undefined && !WORLD_SUPPORTED_CAMERAS.has(out.camera)) {
    failDecl(file, `world preview does not support camera = "${out.camera}"`);
  }
  if ((out.position !== undefined) !== (out.target !== undefined)) {
    failDecl(file, 'world preview position and target must be specified together');
  }
};

type CapturePreviewOptions = Pick<DeclaredPreviewSpec, 'sheet' | 'texture' | 'mode' | 'clip'>;

interface CapturePreviewFailure {
  readonly field: keyof DeclaredPreviewSpec;
  readonly message: string;
}

/** The supported GIF capture combinations, shared by declarations and observation adapters. */
export const validateCapturePreview = (
  kind: DeclaredAssetKind,
  gif: boolean,
  view: CapturePreviewOptions,
): CapturePreviewFailure | null => {
  if (!gif) return null;
  if (kind !== 'model' && kind !== 'structure' && kind !== 'vfx') {
    return { field: 'kind', message: `${kind} preview does not support kind = "gif"` };
  }
  if (view.sheet !== undefined) {
    return { field: 'sheet', message: 'preview with kind = "gif" cannot specify sheet' };
  }
  if (view.texture !== undefined) {
    return { field: 'texture', message: 'preview with kind = "gif" does not support texture' };
  }
  if (kind === 'model' && (view.mode ?? 'motion') === 'motion' && !view.clip) {
    return {
      field: view.mode === undefined ? 'kind' : 'mode',
      message: 'model motion GIF requires a clip',
    };
  }
  return null;
};

const previewSpan = (raw: RawDeclaredPreview, key: string): SourceSpan | undefined =>
  raw.fieldSpans?.[key] ?? raw.fieldSpans?.[''];

const assertCameraBlockKind = (
  kind: DeclaredAssetKind,
  raw: RawDeclaredPreview,
  file: string,
): void => {
  if (raw.camera && kind !== 'world' && kind !== 'model' && kind !== 'structure') {
    failDecl(file, 'camera block requires world, model or structure', previewSpan(raw, ''));
  }
};

/** Validates and freezes a single `preview` declaration for an asset kind. */
export const validateSinglePreview = (
  kind: DeclaredAssetKind,
  raw: RawDeclaredPreview,
  seen: Set<string>,
  file: string,
): DeclaredPreviewSpec => {
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(raw.name)) {
    failDecl(file, `Invalid preview name "${raw.name}"`);
  }
  if (seen.has(raw.name)) failDecl(file, `Duplicate preview view "${raw.name}"`);
  seen.add(raw.name);
  const out: MutablePreview = { name: raw.name };
  assertCameraBlockKind(kind, raw, file);
  for (const [key, val] of Object.entries(raw.properties)) {
    const span = previewSpan(raw, key);
    Reflect.set(out, key, validatePreviewField(kind, key, val, file, span));
  }
  const captureFailure = validateCapturePreview(kind, out.kind === 'gif', out);
  if (captureFailure) {
    failDecl(file, captureFailure.message, previewSpan(raw, captureFailure.field));
  }
  if (kind === 'world') assertWorldPreviewSpec(out, file);
  if (kind === 'model' && out.mode === 'build') {
    const err = validateModelBuildPreview(out);
    if (err) failDecl(file, err, previewSpan(raw, 'mode'));
  }
  if (out.sheet === 'turnaround' && kind !== 'model' && kind !== 'structure') {
    failDecl(file, 'sheet turnaround requires model or structure asset');
  }
  if (
    (out.sheet === 'exterior' || out.sheet === 'cutaway' || out.sheet === 'interior') &&
    kind !== 'structure'
  ) {
    failDecl(file, `sheet ${out.sheet} requires structure asset`);
  }
  return Object.freeze(out);
};

const decodePreviewExpr = (
  entry: Extract<AshfoxNamedBlock['block']['statements'][number], { readonly kind: 'assign' }>,
  file: string,
): unknown => {
  if (entry.value.kind === 'tuple') {
    const nums = entry.value.elements.map((el) => ashfoxScalarExprValue(el));
    if (!nums.every((item) => item.ok && typeof item.value === 'number')) {
      failDecl(file, `Unexpected tuple expression in preview field "${entry.path}"`);
    }
    return nums.map((item) => (item.ok ? item.value : 0));
  }
  const decoded = ashfoxScalarExprValue(entry.value);
  if (!decoded.ok) failDecl(file, `Unexpected declaration expression "${decoded.kind}"`);
  return decoded.value;
};

/** Lowers an `ashfox 1` named `preview` block AST node into a `RawDeclaredPreview`. */
export const lowerPreviewFromBlock = (stmt: AshfoxNamedBlock, file: string): RawDeclaredPreview => {
  if (stmt.typeRef || stmt.implementsRef || stmt.forRef) {
    failDecl(file, 'Unexpected preview header clause');
  }
  const properties: Record<string, unknown> = {};
  const fieldSpans: Record<string, SourceSpan> = Object.assign(Object.create(null), {
    '': stmt.span,
  });
  let camera: CameraOverrides | undefined;
  for (const entry of stmt.block.statements) {
    if (entry.kind === 'named-block' && entry.blockKind === 'camera') {
      camera = lowerCameraFromBlock(entry, file, camera);
      continue;
    }
    if (entry.kind !== 'assign' || entry.easing !== null) {
      failDecl(file, 'Expected preview field assignment');
    }
    assertNewPreviewField(properties, entry.path, file, entry.span);
    properties[entry.path] = decodePreviewExpr(entry, file);
    fieldSpans[entry.path] = entry.span;
  }
  return { name: stmt.name ?? 'default', properties, fieldSpans, ...(camera ? { camera } : {}) };
};
