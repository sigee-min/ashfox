import type { CameraOverrides } from '../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import { SourceFailureError } from '../../project/source/failure';
import {
  previewRequestFailure,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import type { DeclaredPreviewSpec } from '../../project/directory/previewDecl';
import type { WorldSourceUnit } from '../../project/world';
import type { CameraResolver } from './resolve';
import { resolvePreviewCamera } from './views';
import { createPresetLookResolver } from '../look/resolve';

export interface WorldPreviewRequest {
  readonly onPerspectiveView?: () => void;
  readonly previewViews: readonly string[];
  readonly controls?: Pick<DeclaredPreviewSpec, 'quality' | 'look'> & {
    readonly cameraOverrides?: CameraOverrides;
  };
}

/** Apply capture overrides to authored fields before resolving the lens. A resolved
 * preset cannot distinguish inherited defaults from explicit preview overrides. */
export function resolveWorldPreviews(
  declarations: AssetDeclarations,
  request: WorldPreviewRequest,
  context: {
    readonly unit: WorldSourceUnit;
    readonly look: ResolvedLook;
    readonly file: string;
    readonly resolver: CameraResolver;
    readonly readSource: (path: string) => string | undefined;
  },
): AssetDeclarations {
  const { unit, file, resolver, readSource } = context;
  const resolvePreset = createPresetLookResolver(file, readSource);
  const selected = new Set(request.previewViews);
  const { cameraOverrides, ...controls } = request.controls ?? {};
  const byName = new Map(declarations.previews.map((spec) => [spec.name, spec]));
  for (const name of selected) {
    const spec = byName.get(name);
    const failure = previewRequestFailure(declarations, name, spec, true, Boolean(cameraOverrides));
    if (failure) throw new SourceFailureError([{ ...failure, file }]);
    if (spec?.camera !== 'top') request.onPerspectiveView?.();
  }
  const raw = new Map(unit.previews.map((p) => [p.name, p.camera]));
  const views = [...declarations.previews];
  if (selected.has('default') && !raw.has('default')) views.push({ name: 'default' });
  const previews = views.map((spec) => {
    if (!selected.has(spec.name)) return spec;
    const view = { ...spec, ...controls };
    if (view.camera === 'top') return view;
    const resolvedLook = view.look ? resolvePreset(view.look) : context.look;
    const resolvedCamera = resolvePreviewCamera(
      resolver,
      'world',
      resolvedLook.exposureEv,
      file,
      unit.camera,
      raw.get(view.name),
      cameraOverrides,
    );
    return Object.freeze({ ...view, resolvedCamera, resolvedLook });
  });
  return Object.freeze({ ...declarations, previews: Object.freeze(previews) });
}
