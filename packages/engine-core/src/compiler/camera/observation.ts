import type { CameraOverrides } from '../../../../../packages/library/sdk/spec/camera';
import { SourceFailureError } from '../../project/source/failure';
import {
  previewRequestFailure,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import type { DeclaredPreviewSpec } from '../../project/directory/previewDecl';
import type { WorldSourceUnit } from '../../project/world';
import { resolveWorldView, type WorldViewContext } from './views';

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
  context: WorldViewContext & { readonly unit: WorldSourceUnit },
): AssetDeclarations {
  const { unit, file } = context;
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
    return Object.freeze({
      ...view,
      ...resolveWorldView(context, unit.camera, view, raw.get(view.name), cameraOverrides),
    });
  });
  return Object.freeze({ ...declarations, previews: Object.freeze(previews) });
}
