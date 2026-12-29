import { BuildFailure } from '@ashfox/asset-build';
import {
  previewRequestFailure,
  validateCapturePreview,
  validateModelBuildPreview,
} from '@ashfox/engine-core';
import { WORLD_TIME_STAGES } from '../../../../packages/library/sdk/spec/timeStages';
import {
  DEFAULT_VIEW,
  validateWorldObservationLook,
  type RenderControls,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';
import type { Prepared, PreviewIndex } from './contract';
import { buildPreviewView, WORLD_DIRECTIONAL_AZIMUTH } from './worldView';

const MODEL_ONLY_VIEW_KEYS = [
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
] as const;
const VFX_WORLD_VIEW_KEYS = new Set(['camera', 'azimuth', 'elevation', 'zoom', 'time']);
const WORLD_SUPPORTED_BACKGROUNDS = new Set(['environment', 'transparent']);

const WORLD_STAGES = new Set<ViewOptions['stage']>(WORLD_TIME_STAGES);

export const indexPreviews = ({ previews }: Prepared['declarations']): PreviewIndex => {
  const index = new Map<string, (typeof previews)[number]>();
  for (const spec of previews) {
    if (!index.has(spec.name)) index.set(spec.name, spec);
  }
  return index;
};

const failOption = (message: string): never => {
  throw new BuildFailure('observe.option', message, 2);
};

const assertWorldWeatherOptions = (kind: Prepared['kind'], v: ViewOptions): void => {
  if (v.quality !== undefined || v.look !== undefined) {
    if (kind === 'sprite' || kind === 'sound') failOption('look and quality require a 3D source');
    if (kind === 'world' && v.camera === 'top')
      failOption('world preview with camera = "top" does not support quality or look');
  }
  if (v.weather !== undefined || v.wetness !== undefined || v.rain !== undefined) {
    if (kind !== 'world') failOption('weather, wetness, and rain require a world source');
    if (v.camera === 'top')
      failOption('world preview with camera = "top" does not support weather, wetness, or rain');
  }
  try {
    validateWorldObservationLook(v);
  } catch (error) {
    failOption(error instanceof Error ? error.message : String(error));
  }
};

const assertWorldRenderOptions = (v: ViewOptions): void => {
  if (!WORLD_SUPPORTED_BACKGROUNDS.has(v.background))
    throw new BuildFailure(
      'observe.option',
      `world preview does not support background = "${v.background}"`,
      2,
    );
  if (v.fps !== DEFAULT_VIEW.fps || v.duration !== undefined)
    throw new BuildFailure('observe.option', 'world preview does not support fps or duration', 2);
  if (v.stage !== 'final' && !WORLD_STAGES.has(v.stage))
    throw new BuildFailure(
      'observe.option',
      `world preview does not support stage = "${v.stage}"`,
      2,
    );
  if ((v.position !== undefined) !== (v.target !== undefined))
    throw new BuildFailure(
      'observe.option',
      'world preview position and target must be specified together',
      2,
    );
  if (
    v.camera !== 'top' &&
    v.camera !== 'perspective' &&
    WORLD_DIRECTIONAL_AZIMUTH[v.camera] === undefined
  )
    throw new BuildFailure(
      'observe.option',
      `world preview does not support camera = "${v.camera}"`,
      2,
    );
};

/** Resolves and validates a declared preview view and its render options for an asset kind. */
export const resolveValidatedPreviewView = (
  kind: Prepared['kind'],
  declarations: Prepared['declarations'],
  viewName: string,
  hasEquipment: boolean,
  controls?: RenderControls,
  previews = indexPreviews(declarations),
): { readonly view: ViewOptions; readonly gif: boolean } => {
  const spec = previews.get(viewName);
  const failure = previewRequestFailure(
    declarations,
    viewName,
    spec,
    kind === 'world',
    Boolean(controls?.cameraOverrides),
  );
  if (failure) throw new BuildFailure(failure.code, failure.message, 2);
  const gif = spec?.kind === 'gif';
  const { cameraOverrides: _camera, ...lighting } = controls ?? {};
  const v: ViewOptions = { ...buildPreviewView(spec), ...lighting };
  const captureFailure = validateCapturePreview(kind, gif, v);
  if (captureFailure)
    throw new BuildFailure('observe.option', captureFailure.observationMessage, 2);
  if (kind !== 'model' && kind !== 'structure') {
    const allowVfx = kind === 'vfx' || kind === 'world';
    for (const key of MODEL_ONLY_VIEW_KEYS) {
      if (allowVfx && VFX_WORLD_VIEW_KEYS.has(key)) continue;
      if (v[key] !== DEFAULT_VIEW[key])
        throw new BuildFailure('observe.option', key + ' requires a model or structure', 2);
    }
  }
  if (v.cutaway !== undefined && kind !== 'structure')
    throw new BuildFailure('observe.option', 'cutaway requires a structure source', 2);
  if (kind === 'model' && v.mode === 'build') {
    const err = validateModelBuildPreview({ ...v, gif });
    if (err) throw new BuildFailure('observe.option', err, 2);
  }
  if (kind === 'world') assertWorldRenderOptions(v);
  if (kind !== 'model' && hasEquipment)
    throw new BuildFailure('observe.option', 'equipment requires a model source', 2);
  if (kind !== 'world' && v.stage !== 'final')
    throw new BuildFailure('observe.option', 'time stages require a world source', 2);
  if (kind !== 'world' && (v.position !== undefined || v.target !== undefined))
    throw new BuildFailure('observe.option', 'position and target require a world source', 2);
  assertWorldWeatherOptions(kind, v);
  if (kind !== 'sound' && v.variant !== undefined)
    throw new BuildFailure('observe.option', 'variant requires a sound source', 2);
  return { view: v, gif };
};
