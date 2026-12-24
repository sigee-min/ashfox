import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { validateAssetDeclarations } from '../../project/directory/declarations';
import type { WorldSourceUnit } from '../../project/world';
import type { AshfoxSettingsOverride } from '../../settings';
import { attachPreviewCameras, type WorldPreviewRequest } from '../camera/views';
import { compileFailure, entryTopKind, prepareWorkspaceInputs } from './workspace';
import { type DirectoryEntry } from './units';
import { type DirectoryFailure } from './units';
import { planDirectoryWorld, type WorldDirectoryProduct } from './world';
import { attachSingleWorldPropModels } from './worldModels';

export type { WorldDirectoryProduct };

const planValidatedWorldEntry = (
  entry: DirectoryEntry,
  prep: ReturnType<typeof prepareWorkspaceInputs>,
  request?: WorldPreviewRequest,
) => {
  const plan = planDirectoryWorld(
    prep.filesByPath,
    entry.path,
    prep.config.packages,
    prep.effectiveSettings,
    prep.cache,
    prep.cameraFor,
    request,
  );
  if (plan.unit.id !== entry.entry.entryName) {
    throw new Error(`Entry name must match world id: ${entry.path}`);
  }
  const declarations = (cameraViews = plan.cameraViews) =>
    attachPreviewCameras(
      plan.previews ??
        validateAssetDeclarations('world', plan.unit.outputs, plan.unit.previews, entry.path),
      cameraViews,
    );
  return { plan, declarations };
};

export const prepareWorldWorkspaceEntry = (
  configuration: string,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
  request?: WorldPreviewRequest,
):
  | (WorldDirectoryProduct & {
      readonly ok: true;
      readonly config: DirectoryWorkspace;
      readonly unit: WorldSourceUnit;
    })
  | DirectoryFailure => {
  try {
    const prep = prepareWorkspaceInputs(
      configuration,
      files,
      undefined,
      virtualLibraries,
      settings,
    );
    if (prep.failure) return prep.failure;
    const target = prep.entries[0]!;
    if (prep.entries.length !== 1 || entryTopKind(target.path, prep.filesByPath) !== 'world') {
      throw new Error('Expected single world workspace entry');
    }
    const { plan, declarations } = planValidatedWorldEntry(target, prep, request);
    const world = attachSingleWorldPropModels(
      prep.config,
      prep.filesByPath,
      target.path,
      plan,
      prep,
    );
    return {
      ok: true,
      kind: 'world',
      config: prep.config,
      entry: target.entry,
      sourcePath: target.path,
      declarations: declarations(world.cameraViews),
      unit: plan.unit,
      world,
      propModelSources: plan.propModelSources,
    };
  } catch (error) {
    return compileFailure(error);
  }
};
