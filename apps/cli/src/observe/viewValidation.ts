import { BuildFailure, type Snapshot } from '@ashfox/asset-build';
import {
  formatDidYouMean,
  parseWorldSource,
  validateAssetDeclarations,
  validateCapturePreview,
  validateModelBuildPreview,
} from '@ashfox/engine-core';
import { WORLD_TIME_STAGES } from '@ashfox/engine-core/exports/worldSdk';
import { DEFAULT_VIEW, type ViewOptions } from '@ashfox/render-core/observation/contract';
import type { Prepared } from './contract';
import { readSingleWorldEntry } from './prepare';
import { assertWorldWeatherOptions } from './weather';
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

const assertNonModelViewDefaults = (v: ViewOptions, allowVfx: boolean): void => {
  for (const key of MODEL_ONLY_VIEW_KEYS) {
    if (
      allowVfx &&
      (key === 'camera' ||
        key === 'azimuth' ||
        key === 'elevation' ||
        key === 'zoom' ||
        key === 'time')
    ) {
      continue;
    }
    if (v[key] !== DEFAULT_VIEW[key])
      throw new BuildFailure('observe.option', key + ' requires a model or structure', 2);
  }
};

const STRUCTURE_ONLY_SHEETS = new Set(['exterior', 'cutaway', 'interior']);
const WORLD_SUPPORTED_BACKGROUNDS = new Set(['environment', 'transparent']);
const SPRITE_STAGES = new Set<ViewOptions['stage']>(['final', 'silhouette', 'shade', 'grain']);
const WORLD_STAGES = new Set<ViewOptions['stage']>(WORLD_TIME_STAGES);

const assertWorldRenderOptions = (v: ViewOptions): void => {
  if (v.sheet !== undefined)
    throw new BuildFailure(
      'observe.option',
      `world preview does not support sheet = "${v.sheet}"`,
      2,
    );
  if (!WORLD_SUPPORTED_BACKGROUNDS.has(v.background))
    throw new BuildFailure(
      'observe.option',
      `world preview does not support background = "${v.background}"`,
      2,
    );
  if (v.environment !== DEFAULT_VIEW.environment)
    throw new BuildFailure(
      'observe.option',
      `world preview does not support environment = "${v.environment}"`,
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
  ) {
    throw new BuildFailure(
      'observe.option',
      `world preview does not support camera = "${v.camera}"`,
      2,
    );
  }
};

const assertSheetOptions = (kind: Prepared['kind'], v: ViewOptions): void => {
  if (v.sheet === 'turnaround' && kind !== 'model' && kind !== 'structure')
    throw new BuildFailure('observe.option', 'sheet turnaround requires a model or structure', 2);
  if (v.sheet && STRUCTURE_ONLY_SHEETS.has(v.sheet) && kind !== 'structure')
    throw new BuildFailure('observe.option', `sheet ${v.sheet} requires a structure source`, 2);
};

const assertStageAndFramingOptions = (kind: Prepared['kind'], v: ViewOptions): void => {
  if (kind === 'sprite' && !SPRITE_STAGES.has(v.stage)) {
    throw new BuildFailure(
      'observe.option',
      `sprite preview does not support stage = "${v.stage}"`,
      2,
    );
  }
  if (kind !== 'sprite' && kind !== 'world' && v.stage !== 'final') {
    throw new BuildFailure('observe.option', 'stage requires a sprite or world source', 2);
  }
  const hasWorldCam = v.position !== undefined || v.target !== undefined || v.fov !== undefined;
  if (kind !== 'world' && hasWorldCam) {
    throw new BuildFailure('observe.option', 'position, target, and fov require a world source', 2);
  }
};

const assertRenderOptions = (
  kind: Prepared['kind'],
  hasEquipment: boolean,
  v: ViewOptions,
  gif: boolean,
): void => {
  const captureFailure = validateCapturePreview(kind, gif, v);
  if (captureFailure) throw new BuildFailure('observe.option', captureFailure.message, 2);
  if (kind !== 'model' && kind !== 'structure') {
    assertNonModelViewDefaults(v, kind === 'vfx' || kind === 'world');
  }
  if (v.cutaway !== undefined && kind !== 'structure')
    throw new BuildFailure('observe.option', 'cutaway requires a structure source', 2);
  assertSheetOptions(kind, v);
  if (kind === 'model' && v.mode === 'build') {
    const err = validateModelBuildPreview({ ...v, gif });
    if (err) throw new BuildFailure('observe.option', err, 2);
  }
  if (kind === 'world') assertWorldRenderOptions(v);
  if (kind !== 'model' && hasEquipment)
    throw new BuildFailure('observe.option', 'equipment requires a model source', 2);
  assertStageAndFramingOptions(kind, v);
  assertWorldWeatherOptions(kind, v);
  if (kind !== 'sound' && v.variant !== undefined)
    throw new BuildFailure('observe.option', 'variant requires a sound source', 2);
};

/** Resolves and validates a declared preview view and its render options for an asset kind. */
export const resolveValidatedPreviewView = (
  kind: Prepared['kind'],
  declarations: Prepared['declarations'],
  viewName: string,
  hasEquipment: boolean,
): { readonly view: ViewOptions; readonly gif: boolean } => {
  const spec = declarations.previews.find((p) => p.name === viewName);
  if (!spec && viewName !== 'default') {
    const declared = ['default', ...declarations.previews.map((p) => p.name)];
    throw new BuildFailure(
      'observe.view',
      `Unknown preview view: ${viewName}.${formatDidYouMean(viewName, declared)} Declared views: ${declared.join(', ')}`,
      2,
    );
  }
  const gif = spec?.kind === 'gif';
  const view = buildPreviewView(spec);
  assertRenderOptions(kind, hasEquipment, view, gif);
  return { view, gif };
};

/**
 * Returns the first WebGL preview size when a sealed world snapshot and every requested view
 * pass render validation and at least one view needs Chrome, or `undefined` otherwise.
 */
export const worldRenderPreviewSize = (
  snapshot: Snapshot,
  previewViews: readonly string[],
  hasEquipment: boolean,
): { readonly width: number; readonly height: number } | undefined => {
  try {
    const entryFile = readSingleWorldEntry(snapshot);
    if (!entryFile) return undefined;
    const unit = parseWorldSource(entryFile.source, entryFile.path);
    const declarations = validateAssetDeclarations(
      'world',
      unit.outputs,
      unit.previews,
      entryFile.path,
    );
    let size: { readonly width: number; readonly height: number } | undefined;
    for (const name of previewViews) {
      const { view } = resolveValidatedPreviewView('world', declarations, name, hasEquipment);
      if (view.camera !== 'top' && !size) size = { width: view.width, height: view.height };
    }
    return size;
  } catch {
    return undefined;
  }
};
