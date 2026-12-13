import type { WorldSourceUnit } from '../../project/world/contract';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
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

export const resolvePreviewCamera = (
  resolver: CameraResolver,
  kind: 'world' | 'model' | 'structure',
  lookEv: number,
  source: string,
  world?: CameraOverrides,
  preview?: CameraOverrides,
  controls?: CameraOverrides,
): ResolvedCamera =>
  resolver.resolve(
    kind === 'world' ? 'world_preview' : kind,
    lookEv,
    { ...world, ...preview, ...controls },
    source,
  );

export const resolveCameraViews = (
  resolver: CameraResolver,
  kind: 'world' | 'model' | 'structure',
  lookEv: number,
  previews: readonly RawDeclaredPreview[],
  source: string,
  overrides?: CameraOverrides,
): CameraViews => {
  const camera = resolver.resolve(
    kind === 'world' ? 'world_spawn' : kind,
    lookEv,
    overrides,
    source,
  );

  return Object.freeze({
    camera,
    previews: Object.freeze(
      previews.map((preview) =>
        Object.freeze({
          name: preview.name,
          camera: resolvePreviewCamera(resolver, kind, lookEv, source, overrides, preview.camera),
        }),
      ),
    ),
  });
};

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
  inputs: {
    readonly cameraResolver: CameraResolver;
    readonly look: Pick<ResolvedLook, 'exposureEv'>;
    readonly file: string;
  },
): CameraViews =>
  resolveCameraViews(
    inputs.cameraResolver,
    'world',
    inputs.look.exposureEv,
    source.previews,
    inputs.file,
    source.camera,
  );
