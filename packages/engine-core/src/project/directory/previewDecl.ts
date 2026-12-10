import type { ProgramToken } from '../program/syntax/lex';
import type { AshfoxNamedBlock } from '../program/syntax/blockAst';
import { ashfoxScalarExprValue } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import { SourceFailureError, sourceLocation } from '../source/failure';
import { formatDidYouMean } from '../source/suggest';
import { validateModelBuildPreview } from './buildPreview';
import {
  WORLD_TIME_STAGES,
  type WorldTimeStage,
} from '../../../../../library/sdk/spec/worldManifest';

export type DeclaredAssetKind = 'model' | 'sprite' | 'sound' | 'structure' | 'vfx' | 'world';

export interface DeclaredPreviewSpec {
  readonly name: string;
  readonly kind?: 'still' | 'gif';
  readonly width?: number;
  readonly height?: number;
  readonly camera?: (typeof PREVIEW_ENUMS.camera)[number];
  readonly azimuth?: number;
  readonly elevation?: number;
  readonly zoom?: number;
  readonly environment?: 'studio' | 'day' | 'evening' | 'night';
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
  readonly fov?: number;
  readonly weather?: 'clear' | 'rain' | 'snowstorm' | 'ashfall';
  readonly wetness?: number;
  readonly rain?: number;
  readonly reflections?: 'off' | 'puddle_env' | 'ssr';
}

export interface RawDeclaredPreview {
  readonly name: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly fieldSpans?: Readonly<Record<string, SourceSpan>>;
}

const SPRITE_PREVIEW_STAGES = ['final', 'silhouette', 'shade', 'grain'] as const;

const PREVIEW_ENUMS = {
  kind: ['still', 'gif'],
  camera: ['perspective', 'native', 'front', 'back', 'left', 'right', 'top', 'bottom'],
  environment: ['studio', 'day', 'evening', 'night'],
  background: ['environment', 'transparent', 'checker', 'light', 'dark'],
  sheet: ['turnaround', 'inspect', 'exterior', 'cutaway', 'interior', 'flipbook'],
  mode: ['motion', 'turntable', 'build'],
  weather: ['clear', 'rain', 'snowstorm', 'ashfall'],
  reflections: ['off', 'puddle_env', 'ssr'],
} as const;

const PREVIEW_NUMERIC_RANGES: Readonly<Record<string, readonly [number, number, boolean]>> = {
  width: [16, 2048, true],
  height: [16, 2048, true],
  azimuth: [-360, 360, false],
  elevation: [-89, 89, false],
  zoom: [0.1, 10, false],
  fov: [15, 110, false],
  time: [0, 60, false],
  fps: [1, 30, true],
  duration: [0.01, 30, false],
  scale: [1, 32, true],
  cutaway: [1, 64, true],
  wetness: [0, 1, false],
  rain: [0, 1, false],
};

/** World-only weather look keys; any other asset kind fails closed. */
const WORLD_WEATHER_KEYS = new Set(['weather', 'wetness', 'rain', 'reflections']);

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
  'environment',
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
  'fov',
  'weather',
  'wetness',
  'rain',
  'reflections',
]);

/** Throws a located `declaration.contract` source failure for an outputs/preview declaration. */
export function failDecl(file: string, message: string, span?: SourceSpan): never {
  const location = sourceLocation(file, span);
  throw new SourceFailureError([
    {
      code: 'declaration.contract',
      file,
      message,
      ...(location ? { location } : {}),
    },
  ]);
}

/** Reads a signed numeric, string, boolean, or identifier scalar token from a declaration block. */
export const readScalarToken = (
  tokens: readonly ProgramToken[],
  index: number,
  file: string,
): { readonly value: unknown; readonly nextIndex: number } => {
  const tok = tokens[index];
  if (!tok || tok.kind === 'eof') failDecl(file, 'Unexpected end of declaration block');
  if (tok.kind === 'symbol' && tok.value === '-') {
    const num = tokens[index + 1];
    if (num?.kind !== 'number') failDecl(file, 'Expected number after "-"');
    return { value: -Number(num.value), nextIndex: index + 2 };
  }
  if (tok.kind === 'number') return { value: Number(tok.value), nextIndex: index + 1 };
  if (tok.kind === 'string') return { value: tok.value, nextIndex: index + 1 };
  if (tok.kind === 'identifier') {
    if (tok.value === 'true') return { value: true, nextIndex: index + 1 };
    if (tok.value === 'false') return { value: false, nextIndex: index + 1 };
    return { value: tok.value, nextIndex: index + 1 };
  }
  return failDecl(file, `Unexpected token "${tok.value}"`);
};

/** Expects the token at `index` to match `value` and returns the next token index. */
export const expectTok = (
  tokens: readonly ProgramToken[],
  index: number,
  value: string,
  file: string,
): number => {
  const tok = tokens[index];
  if (tok?.value !== value) failDecl(file, `Expected "${value}", got "${tok?.value ?? 'EOF'}"`);
  return index + 1;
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
  while (tokens[i] && tokens[i]!.value !== '}') {
    const keyTok = tokens[i];
    if (keyTok?.kind !== 'identifier') failDecl(file, 'Expected preview field name');
    if (Object.hasOwn(properties, keyTok.value)) {
      failDecl(file, `Duplicate preview field "${keyTok.value}"`);
    }
    i = expectTok(tokens, i + 1, '=', file);
    const scalar = readScalarToken(tokens, i, file);
    properties[keyTok.value] = scalar.value;
    i = expectTok(tokens, scalar.nextIndex, ';', file);
    fieldSpans[keyTok.value] = { start: keyTok.span.start, end: tokens[i - 1]!.span.end };
  }
  i = expectTok(tokens, i, '}', file);
  fieldSpans[''] = { start: tokens[startIndex]!.span.start, end: tokens[i - 1]!.span.end };
  return { preview: { name, properties, fieldSpans }, nextIndex: i };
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
    if (typeof val !== 'string' || !(WORLD_TIME_STAGES as readonly string[]).includes(val)) {
      failDecl(file, `Invalid stage "${String(val)}"`, span);
    }
    return val;
  }
  failDecl(file, 'stage requires sprite or world asset', span);
};

const validateWorldCameraKey = (
  kind: DeclaredAssetKind,
  key: 'position' | 'target' | 'fov',
  val: unknown,
  file: string,
  span?: SourceSpan,
): unknown => {
  if (kind !== 'world') failDecl(file, `${key} requires world asset`, span);
  if (key === 'fov') return validatePreviewValue(key, val, file, span);
  if (!isVec3Value(val)) failDecl(file, `Preview field ${key} must be a 3-number tuple`, span);
  return val;
};

const validatePreviewField = (
  kind: DeclaredAssetKind,
  key: string,
  val: unknown,
  file: string,
  span?: SourceSpan,
): unknown => {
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
  if (key === 'position' || key === 'target' || key === 'fov') {
    return validateWorldCameraKey(kind, key, val, file, span);
  }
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
  if (out.environment !== undefined)
    failDecl(file, `world preview does not support environment = "${out.environment}"`);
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
  for (const entry of stmt.block.statements) {
    if (entry.kind !== 'assign' || entry.easing !== null) {
      failDecl(file, 'Expected preview field assignment');
    }
    if (Object.hasOwn(properties, entry.path)) {
      failDecl(file, `Duplicate preview field "${entry.path}"`);
    }
    properties[entry.path] = decodePreviewExpr(entry, file);
    fieldSpans[entry.path] = entry.span;
  }
  return { name: stmt.name ?? 'default', properties, fieldSpans };
};
