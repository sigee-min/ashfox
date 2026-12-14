import type { WorldSourceUnit } from '../../project/world/contract';
import { validateSinglePreview } from '../../project/directory/previewDecl';
import type { LookPresetId, ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import type {
  CameraOverrides,
  ResolvedCamera,
} from '../../../../../packages/library/sdk/spec/camera';
import type { RawDeclaredPreview, DeclaredPreviewSpec } from '../../project/directory/previewDecl';
import type { AssetDeclarations } from '../../project/directory/declarations';
import type { CameraResolver } from './resolve';

type PreviewCamera = Readonly<{ name: string; camera: ResolvedCamera }>;

export interface CameraViews {
  readonly camera: ResolvedCamera;
  readonly previews: readonly PreviewCamera[];
}

export interface WorldViewContext {
  readonly cameraResolver: CameraResolver;
  readonly file: string;
  readonly look: ResolvedLook;
  readonly resolvePreset: (preset: LookPresetId) => ResolvedLook;
}

export const resolveWorldView = (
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
    previews.map(({ name, camera }) =>
      Object.freeze({ name, camera: resolver.resolve(kind, exposureEv, camera, source) }),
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
  source: WorldSourceUnit,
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
