import {
  CAMERA_VIEW_KINDS,
  readResolvedCamera,
  type CameraOverrides,
  type CameraPresetId,
  type CameraViewKind,
  type ResolvedCamera,
} from '../../../../../packages/library/sdk/spec/camera';
import type { LookPresetId, ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import { deepFreeze } from '../../immutable';
import {
  previewRequestFailure,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import { failDecl } from '../../project/directory/declTokens';
import {
  validateSinglePreview,
  type DeclaredPreviewSpec,
  type RawDeclaredPreview,
} from '../../project/directory/previewDecl';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { ashfoxScalarExprValue } from '../../project/program/syntax/blockLowering';
import type { SourceSpan } from '../../project/source/contract';
import { SourceFailureError } from '../../project/source/failure';
import {
  readRecordModule,
  singleModuleRecords,
  type RecordRegistry,
} from '../../project/stdlib/records';
import { presetLabel } from '../look/resolve';

export interface CameraResolver {
  readonly resolve: (
    kind: CameraViewKind,
    lookEv: number,
    overrides?: CameraOverrides,
    file?: string,
    span?: SourceSpan,
  ) => ResolvedCamera;
}

type PreviewCamera = Readonly<{ name: string; camera: ResolvedCamera }>;

/** The authored camera fields of a world. */
interface WorldViewSource {
  readonly previews: readonly RawDeclaredPreview[];
  readonly camera?: CameraOverrides;
}

interface CameraViews {
  readonly camera: ResolvedCamera;
  readonly previews: readonly PreviewCamera[];
}

export interface WorldViewContext {
  readonly cameraResolver: CameraResolver;
  readonly file: string;
  readonly look: ResolvedLook;
  readonly resolvePreset: (preset: LookPresetId) => ResolvedLook;
}

export interface WorldPreviewRequest {
  /** Once per named view that exists, in order: each is drawn by the renderer. */
  readonly onView?: () => void;
  readonly previewViews: readonly string[];
  readonly controls?: Pick<DeclaredPreviewSpec, 'quality' | 'look'> & {
    readonly cameraOverrides?: CameraOverrides;
  };
}

const resolveRecord = (
  viewKind: CameraViewKind,
  preset: CameraPresetId,
  fields: Readonly<Record<string, unknown>>,
  lookEv: number,
  file: string,
): ResolvedCamera => {
  const { ev_compensation, ...lens } = fields;
  try {
    return deepFreeze(
      readResolvedCamera({
        ...lens,
        preset,
        viewKind,
        exposure: {
          exposureEv: lookEv,
          evCompensation: ev_compensation,
          targetEv: lookEv + Number(ev_compensation),
        },
      }),
    );
  } catch (err) {
    return failDecl(file, err instanceof Error ? err.message : String(err));
  }
};

const readRules = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
  presets: ReadonlySet<string>,
): ReadonlyMap<CameraViewKind, CameraPresetId> => {
  const rules = new Map<CameraViewKind, CameraPresetId>();
  for (const [key, expr] of fields) {
    const kind = CAMERA_VIEW_KINDS.find((k) => k === key);
    const decoded = ashfoxScalarExprValue(expr);
    if (!decoded.ok) failDecl(file, 'Camera design expects a scalar', expr.span);
    const preset =
      typeof decoded.value === 'string' && presets.has(decoded.value) ? decoded.value : undefined;
    if (!kind || !preset) failDecl(file, 'Invalid camera view-kind rule ' + key, expr.span);
    rules.set(kind, preset);
  }
  for (const kind of CAMERA_VIEW_KINDS) {
    if (!rules.has(kind)) failDecl(file, 'Missing camera rule ' + kind);
  }
  return rules;
};

export const inspectionCamera = (
  file: string,
  workspace: RecordRegistry | undefined,
  missing: () => void,
): CameraResolver => ({
  resolve(kind, ev, { preset, ...fields } = {}, owner = file, span) {
    if (preset && (!workspace || !preset.includes('.'))) missing();
    const base =
      preset && workspace
        ? workspace.get('camera_preset', { id: preset, file: owner, span }).value
        : kind === 'structure'
          ? { fov: 50, focus: 'auto_center', distance: 12, ev_compensation: 0 }
          : { fov: 42, focus: 'subject', distance: 5, ev_compensation: 0 };
    return resolveRecord(kind, preset ?? 'inspection', { ...base, ...fields }, ev, owner);
  },
});

export const createCameraResolver = (
  source: string | undefined,
  file: string,
  workspace?: RecordRegistry,
): CameraResolver => {
  if (source === undefined) failDecl(file, 'Missing implicit camera module');
  const unit = readRecordModule(file, source);
  const records = workspace ?? singleModuleRecords(file, unit);
  const presets = new Map<string, string>();
  for (const { id, value, file: module } of records.all('camera_preset')) {
    if (module !== file) continue;
    const label = presetLabel(id);
    resolveRecord('world_spawn', label, value, 0, file);
    presets.set(label, id);
  }
  const [rules] = unit.designs.values();
  if (!rules || unit.designs.size !== 1) failDecl(file, 'Expected one camera view-kind design');
  const defaults = readRules(rules, file, new Set(presets.keys()));
  return {
    resolve: (kind, lookEv, overrides = {}, owner = file, span) => {
      const { preset = defaults.get(kind)!, ...fields } = overrides;
      const entry = records.get('camera_preset', {
        id: presets.get(preset) ?? preset,
        target: preset.includes('.') ? undefined : file,
        file: owner,
        span,
      });
      return resolveRecord(kind, preset, { ...entry.value, ...fields }, lookEv, owner);
    },
  };
};

const resolveWorldView = (
  { cameraResolver, look, resolvePreset, file }: WorldViewContext,
  world: CameraOverrides | undefined,
  view: DeclaredPreviewSpec,
  preview: CameraOverrides | undefined,
  controls?: CameraOverrides,
) => {
  const resolvedLook = view.look ? resolvePreset(view.look) : look;
  const resolvedCamera = cameraResolver.resolve(
    'world_preview',
    resolvedLook.exposureEv,
    { ...world, ...preview, ...controls },
    file,
  );
  return { resolvedCamera, resolvedLook };
};

const cameraViews = (camera: ResolvedCamera, previews: readonly PreviewCamera[]): CameraViews =>
  Object.freeze({ camera, previews: Object.freeze(previews) });

export const resolveCameraViews = (
  resolver: CameraResolver,
  kind: 'model' | 'structure',
  { exposureEv }: Pick<ResolvedLook, 'exposureEv'>,
  previews: readonly RawDeclaredPreview[],
  source: string,
): CameraViews =>
  cameraViews(
    resolver.resolve(kind, exposureEv, undefined, source),
    previews.map(({ name, camera, fieldSpans }) =>
      Object.freeze({
        name,
        camera: resolver.resolve(kind, exposureEv, camera, source, fieldSpans?.['']),
      }),
    ),
  );

export const attachPreviewCameras = (
  declarations: AssetDeclarations,
  views: CameraViews,
): AssetDeclarations => {
  const byName = new Map(views.previews.map((p) => [p.name, p.camera]));
  const previews: DeclaredPreviewSpec[] = declarations.previews.map((p) => {
    const resolvedCamera = p.resolvedCamera ?? byName.get(p.name);
    if (!resolvedCamera) throw new Error('Missing resolved camera for preview ' + p.name);
    return Object.freeze({ ...p, resolvedCamera });
  });
  return Object.freeze({ ...declarations, previews: Object.freeze(previews) });
};

export const resolveWorldCameraViews = (
  source: WorldViewSource,
  inputs: WorldViewContext,
): CameraViews => {
  const { cameraResolver, look, file } = inputs;
  const camera = cameraResolver.resolve('world_spawn', look.exposureEv, source.camera, file);
  const seen = new Set<string>();
  return cameraViews(
    camera,
    source.previews.map((raw) => {
      const view = validateSinglePreview('world', raw, seen, file);
      const { resolvedCamera } = resolveWorldView(inputs, source.camera, view, raw.camera);
      return Object.freeze({ name: raw.name, camera: resolvedCamera });
    }),
  );
};

/** Apply capture overrides to authored fields before resolving the lens. */
export function resolveWorldPreviews(
  declarations: AssetDeclarations,
  request: WorldPreviewRequest,
  context: WorldViewContext & { readonly unit: WorldViewSource },
): AssetDeclarations {
  const { unit, file } = context;
  const selected = new Set(request.previewViews);
  const { cameraOverrides, ...controls } = request.controls ?? {};
  const byName = new Map(declarations.previews.map((spec) => [spec.name, spec]));
  for (const name of selected) {
    const spec = byName.get(name);
    const failure = previewRequestFailure(declarations, name, spec, true, Boolean(cameraOverrides));
    if (failure) throw new SourceFailureError([{ ...failure, file }]);
    request.onView?.();
  }
  const raw = new Map(unit.previews.map((p) => [p.name, p.camera]));
  const views = [...declarations.previews];
  if (selected.has('default') && !raw.has('default')) views.push({ name: 'default' });
  const previews = views.map((spec) => {
    if (!selected.has(spec.name)) return spec;
    const view = { ...spec, ...controls };
    return Object.freeze({
      ...view,
      ...resolveWorldView(context, unit.camera, view, raw.get(view.name), cameraOverrides),
    });
  });
  return Object.freeze({ ...declarations, previews: Object.freeze(previews) });
}
