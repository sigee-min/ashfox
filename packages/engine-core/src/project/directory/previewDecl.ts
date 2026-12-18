import {
  type LookPresetId,
  type ResolvedLook,
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../../packages/library/sdk/spec/look';
import {
  cameraFieldError,
  readCameraOverrides,
  type CameraOverrides,
  type ResolvedCamera,
} from '../../../../../packages/library/sdk/spec/camera';

import type { AshfoxNamedBlock, AshfoxExpr } from '../program/syntax/blockAst';
import { ashfoxScalarExprValue } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import { parseFailureError } from '../source/failure';
import { failDecl } from './declTokens';
import { choices } from '@ashfox/internal-contracts';

export const lowerCameraFromBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  previous?: CameraOverrides,
): CameraOverrides => {
  if (previous) failDecl(file, 'Duplicate camera block', stmt.keySpan ?? stmt.span);
  if (stmt.name || stmt.typeRef) failDecl(file, 'Unexpected camera header clause', stmt.span);
  const fields: Record<string, unknown> = Object.create(null);
  for (const entry of stmt.block.statements) {
    if (entry.kind !== 'assign' || entry.easing !== null)
      failDecl(file, 'Expected camera field assignment', entry.span);
    const value = ashfoxScalarExprValue(entry.value);
    if (!value.ok) failDecl(file, 'Expected camera scalar', entry.span);
    const { path: key, keySpan = entry.span } = entry;
    if (Object.hasOwn(fields, key)) failDecl(file, `Duplicate camera field "${key}"`, keySpan);
    const error = cameraFieldError(key, value.value);
    if (error) failDecl(file, error, keySpan);
    fields[key] = value.value;
  }
  if (stmt.block.error) throw stmt.block.error;
  return readCameraOverrides(fields);
};
import { validateModelBuildPreview } from './buildPreview';
import {
  isWorldTimeStage,
  type WorldTimeStage,
} from '../../../../../packages/library/sdk/spec/timeStages';

import {
  exactDecimalParts,
  type DeclarationExpression,
  readLiteral,
  literalExpression,
  readDeclaration,
  type DeclSchema,
  type FieldType,
  type LanguageUnit,
} from '@ashfox/internal-contracts';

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
  readonly resolvedLook?: ResolvedLook;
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

export const previewCameraAliases = (previews: readonly RawDeclaredPreview[]) => {
  const aliases = new Set<string>();
  for (const { camera } of previews) {
    const preset = camera?.preset;
    if (preset?.includes('.')) aliases.add(preset.slice(0, preset.indexOf('.')));
  }
  return aliases;
};

const SPRITE_PREVIEW_STAGES = ['final', 'silhouette', 'shade', 'grain'] as const;

const PREVIEW_ENUMS = {
  kind: ['still', 'gif'],
  camera: ['perspective', 'native', 'front', 'back', 'left', 'right', 'top', 'bottom'],
  background: ['environment', 'transparent', 'checker', 'light', 'dark'],
  sheet: ['turnaround', 'inspect', 'exterior', 'cutaway', 'interior', 'flipbook'],
  mode: ['motion', 'turntable', 'build'],
  quality: Object.keys(LOOK_QUALITY_TIERS),
  weather: ['clear', 'rain', 'snowstorm', 'ashfall'],
} as const;

const PREVIEW_NUMERIC_RANGES: Readonly<Record<string, readonly [number, number, boolean]>> = {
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

const previewField = (type: FieldType) => ({ type, optional: true, doc: type.kind });
const previewFields = Object.fromEntries([
  [
    'size',
    previewField({
      kind: 'vec2',
      unit: 'none',
      min: 16,
      max: 2048,
      integer: true,
    }),
  ] as const,
  ...Object.entries(PREVIEW_ENUMS).map(
    ([key, values]) => [key, previewField({ kind: 'enum', values })] as const,
  ),
  ...Object.entries(PREVIEW_NUMERIC_RANGES).map(
    ([key, [min, max, integer]]) =>
      [key, previewField({ kind: 'number', unit: 'none', min, max, integer })] as const,
  ),
  ...['wireframe', 'skeleton', 'textures'].map(
    (key) => [key, previewField({ kind: 'bool' })] as const,
  ),
  ...['look', 'clip', 'texture', 'variant', 'stage'].map(
    (key) => [key, previewField({ kind: 'string' })] as const,
  ),
]);
export const modelPreviewSchema: DeclSchema = Object.freeze({
  id: 'preview',
  doc: 'model',
  since: 1,
  fields: Object.freeze(
    Object.fromEntries(
      Object.entries(previewFields).filter(
        ([key]) =>
          !WORLD_WEATHER_KEYS.has(key) && !['cutaway', 'scale', 'variant', 'stage'].includes(key),
      ),
    ),
  ),
});
const assertNonempty = (key: string, value: unknown, file: string, span?: SourceSpan): void => {
  if (typeof value !== 'string' || !value.length)
    failDecl(file, `Invalid ${key} preview field, expected a nonempty string`, span);
};

/** Model tokens retain exact decimal inputs until the schema accepts them. */
class ModelPreview implements RawDeclaredPreview {
  readonly properties: RawDeclaredPreview['properties'];
  constructor(
    readonly name: string,
    entries: Parameters<typeof readDeclaration>[1]['entries'],
    readonly fieldSpans: Readonly<Record<string, SourceSpan>>,
    readonly camera: CameraOverrides | undefined,
    file: string,
  ) {
    const result = readDeclaration(
      modelPreviewSchema,
      { entries, span: fieldSpans['']! },
      {
        schemas: {},
        imports: new Set(),
      },
    );
    if (result.diagnostics.length) throw parseFailureError(file, result.diagnostics);
    this.properties = Object.freeze(result.value!);
    for (const [key, value] of Object.entries(this.properties)) {
      if (previewFields[key]!.type.kind === 'string')
        assertNonempty(key, value, file, fieldSpans[key]);
    }
    Object.freeze(this);
  }
}
const KNOWN_PREVIEW_KEYS = new Set([...Object.keys(previewFields), 'at', 'target']);
const checkPreviewField = (key: string, file: string, span?: SourceSpan) => {
  if (!KNOWN_PREVIEW_KEYS.has(key)) {
    failDecl(
      file,
      `Unknown preview field "${key}"`,
      span,
      choices(key, KNOWN_PREVIEW_KEYS, 'preview'),
    );
  }
};
const validatePreviewValue = (
  key: string,
  val: unknown,
  file: string,
  span?: SourceSpan,
): unknown => {
  const type = previewFields[key]!.type;
  if (type.kind === 'string') {
    assertNonempty(key, val, file, span);
    return val;
  }
  const expr = literalExpression(val);
  const input =
    type.kind === 'vec2' && Array.isArray(val)
      ? { kind: 'tuple' as const, elements: val.map(literalExpression), span: expr.span }
      : expr;
  if (readLiteral(type, input).value) return val;
  if (type.kind === 'enum') failDecl(file, `Invalid ${key} "${String(val)}"`, span);
  if (type.kind === 'bool') failDecl(file, `Preview field ${key} must be boolean`, span);
  failDecl(file, `Preview field ${key} out of range`, span);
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
  key: 'at' | 'target',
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
  checkPreviewField(key, file, span);
  if (key === 'cutaway' && kind !== 'structure')
    failDecl(file, 'cutaway requires structure asset', span);
  if (key === 'stage') return validateStageValue(kind, val, file, span);
  if (key === 'scale' && kind !== 'sprite') failDecl(file, 'scale requires sprite asset', span);
  if (key === 'variant' && kind !== 'sound') failDecl(file, 'variant requires sound asset', span);
  if (key === 'at' || key === 'target') {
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
  if (out.fps !== undefined || out.duration !== undefined)
    failDecl(file, 'world preview does not support fps or duration');
  if (out.background !== undefined && !WORLD_SUPPORTED_BACKGROUNDS.has(out.background))
    failDecl(file, `world preview does not support background = "${out.background}"`);
  if (out.camera !== undefined && !WORLD_SUPPORTED_CAMERAS.has(out.camera)) {
    failDecl(file, `world preview does not support camera = "${out.camera}"`);
  }
  if ((out.position !== undefined) !== (out.target !== undefined)) {
    failDecl(file, 'world preview at and target must be specified together');
  }
};

type CapturePreviewOptions = Pick<DeclaredPreviewSpec, 'sheet' | 'texture' | 'mode' | 'clip'>;

interface CapturePreviewFailure {
  readonly field: keyof DeclaredPreviewSpec;
  readonly observationMessage: string;
  readonly message: string;
}

const captureError = (
  field: keyof DeclaredPreviewSpec,
  message: string,
  observationMessage = message,
): CapturePreviewFailure => ({ field, message, observationMessage });

const sheetFailure = (
  kind: DeclaredAssetKind,
  sheet: DeclaredPreviewSpec['sheet'],
): CapturePreviewFailure | null => {
  if (sheet === undefined) return null;
  if (kind === 'world')
    return captureError('sheet', `world preview does not support sheet = "${sheet}"`);
  if (sheet === 'turnaround' && kind !== 'model' && kind !== 'structure')
    return captureError(
      'sheet',
      'sheet turnaround requires model or structure asset',
      'sheet turnaround requires a model or structure',
    );
  if ((sheet === 'exterior' || sheet === 'cutaway' || sheet === 'interior') && kind !== 'structure')
    return captureError(
      'sheet',
      `sheet ${sheet} requires structure asset`,
      `sheet ${sheet} requires a structure source`,
    );
  return null;
};

/** Capture combinations shared by declarations and observation adapters. */
export const validateCapturePreview = (
  kind: DeclaredAssetKind,
  gif: boolean,
  view: CapturePreviewOptions,
): CapturePreviewFailure | null => {
  if (!gif) return sheetFailure(kind, view.sheet);
  if (kind !== 'model' && kind !== 'structure' && kind !== 'vfx') {
    return captureError('kind', `${kind} preview does not support kind = "gif"`);
  }
  if (view.sheet !== undefined) {
    return captureError('sheet', 'preview with kind = "gif" cannot specify sheet');
  }
  if (view.texture !== undefined) {
    return captureError('texture', 'preview with kind = "gif" does not support texture');
  }
  if (kind === 'model' && (view.mode ?? 'motion') === 'motion' && !view.clip) {
    return captureError(
      view.mode === undefined ? 'kind' : 'mode',
      'model motion GIF requires a clip',
    );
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
  if (kind === 'world' && raw.properties.camera === 'top' && raw.camera) {
    const field = ['fov', 'focus', 'distance'].find((key) => Object.hasOwn(raw.camera!, key));
    if (field)
      failDecl(file, `Top-down maps do not support camera.${field}`, previewSpan(raw, 'camera'));
  }
  if (raw.camera && kind !== 'world' && kind !== 'model' && kind !== 'structure') {
    failDecl(file, 'camera block requires world, model or structure', previewSpan(raw, ''));
  }
};

const previewProperties = (kind: DeclaredAssetKind, raw: RawDeclaredPreview, file: string) => {
  const out: MutablePreview = { name: raw.name };
  assertCameraBlockKind(kind, raw, file);
  for (const [key, val] of Object.entries(raw.properties)) {
    const value =
      raw instanceof ModelPreview && kind === 'model'
        ? val
        : validatePreviewField(kind, key, val, file, previewSpan(raw, key));
    if (key === 'size' && Array.isArray(value)) {
      [out.width, out.height] = value;
    } else Reflect.set(out, key === 'at' ? 'position' : key, value);
  }
  return out;
};
/** Validates and freezes a single `preview` declaration for an asset kind. */
export const validateSinglePreview = (
  kind: DeclaredAssetKind,
  raw: RawDeclaredPreview,
  seen: Set<string>,
  file: string,
  resolveLook?: (id: string) => unknown,
): DeclaredPreviewSpec => {
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(raw.name)) {
    failDecl(file, `Invalid preview name "${raw.name}"`);
  }
  if (seen.has(raw.name)) failDecl(file, `Duplicate preview view "${raw.name}"`);
  seen.add(raw.name);
  const out = previewProperties(kind, raw, file);
  if (out.look) resolveLook?.(out.look);
  const captureFailure = validateCapturePreview(kind, out.kind === 'gif', out);
  if (captureFailure) {
    failDecl(file, captureFailure.message, previewSpan(raw, captureFailure.field));
  }
  if (kind === 'world') assertWorldPreviewSpec(out, file);
  if (kind === 'model' && out.mode === 'build') {
    const err = validateModelBuildPreview(out);
    if (err) failDecl(file, err, previewSpan(raw, 'mode'));
  }
  return Object.freeze(out);
};

const decodePreviewExpr = (
  properties: Record<string, unknown>,
  entry: Extract<AshfoxNamedBlock['block']['statements'][number], { readonly kind: 'assign' }>,
  file: string,
): unknown => {
  checkPreviewField(entry.path, file, entry.span);
  if (Object.hasOwn(properties, entry.path))
    failDecl(file, `Duplicate preview field "${entry.path}"`, entry.span);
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

// Binary64 midpoints are multiples of 2^-1075. A sticky digit preserves
// rounding and exact boundary comparisons without growing the bigint.
const boundedDecimal = (text: string) => {
  if (/[eE]/u.test(text) || !Number.isFinite(Number(text))) return null;
  const compact = text.replace(/^0+(?=\d)/u, '');
  const dot = compact.indexOf('.');
  const end = dot + 1076;
  return exactDecimalParts(
    dot < 0 || compact.length <= end
      ? compact
      : compact.slice(0, end) + (/[1-9]/u.test(compact.slice(end)) ? '1' : ''),
  );
};

const modelLiteral = (key: string, expr: AshfoxExpr, file: string): DeclarationExpression => {
  const { span } = expr;
  if (expr.kind === 'tuple') {
    const elements = expr.elements.map((el) => modelLiteral(key, el, file));
    return {
      kind: 'tuple',
      elements,
      span: { start: elements[0]!.span.start, end: elements[1]!.span.end },
    };
  }
  if (expr.kind === 'path' || expr.kind === 'string')
    return {
      kind: modelPreviewSchema.fields[key]?.type?.kind === 'enum' ? 'path' : 'string',
      value: expr.value,
      span,
    };
  if (expr.kind !== 'scalar') return expr;
  const { text } = expr;
  const negative = text.startsWith('-');
  const parts = boundedDecimal(negative ? text.slice(1) : text);
  if (!parts) {
    if (!Object.hasOwn(modelPreviewSchema.fields, key)) return { kind: 'invalid', span };
    failDecl(file, 'Expected a finite unitless preview number', span, {
      actual: text,
      expected: { type: 'unitless number' },
    });
  }
  return {
    kind: 'number',
    ...parts,
    unit: 'plain',
    rawUnit: '',
    span,
    text,
    numerator: negative ? -parts.numerator : parts.numerator,
  };
};

/** Lowers an `ashfox 1` named `preview` block AST node into a `RawDeclaredPreview`. */
export const lowerPreviewFromBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  model = false,
): RawDeclaredPreview => {
  if (stmt.typeRef) {
    failDecl(file, 'Unexpected preview header clause');
  }
  const properties: Record<string, unknown> = {};
  const fieldSpans: Record<string, SourceSpan> = Object.create(null);
  const entries: Parameters<typeof readDeclaration>[1]['entries'][number][] = [];
  let camera: CameraOverrides | undefined;
  for (const entry of stmt.block.statements) {
    if (entry.kind === 'named-block' && entry.blockKind === 'camera') {
      camera = lowerCameraFromBlock(entry, file, camera);
      continue;
    }
    if (entry.kind !== 'assign' || entry.easing !== null) {
      failDecl(file, 'Expected preview field assignment');
    }
    if (model)
      entries.push({
        key: entry.path,
        span: entry.span,
        get value() {
          return modelLiteral(entry.path, entry.value, file);
        },
      });
    else properties[entry.path] = decodePreviewExpr(properties, entry, file);
    fieldSpans[entry.path] = entry.span;
  }
  fieldSpans[''] = stmt.span;
  const name = stmt.name ?? 'default';
  if (model) return new ModelPreview(name, entries, fieldSpans, camera, file);
  return { name, properties, fieldSpans, ...(camera ? { camera } : {}) };
};
