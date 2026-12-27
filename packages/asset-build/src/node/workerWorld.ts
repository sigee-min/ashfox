/**
 * The worker task of one world entry: it lays the world out to check it, and publishes its
 * regional generation to deliver it, so a bundle holds what a build of the world alone writes.
 *
 * Owner: asset-build/node.
 */
import './nodeHash';
import { evaluateStructureQuality, openRegionalWorld } from '@ashfox/engine-core/exports/regional';
import { readDirectoryWorkspace } from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure } from '../bundle/contract';
import { worldGenerationFiles } from './regionalBuild';
import { loadLibraryCatalog } from './stdlib';
import type { BuildWorldTaskInput, NonWorldWorkerTaskResult } from './workerCore';

export const runBuildWorldTask = async (
  task: BuildWorldTaskInput,
): Promise<NonWorldWorkerTaskResult> => {
  const { entry, entryPath, targets, cache, tileWorkers: jobs } = task;
  const world = openRegionalWorld({
    settings: task.settings,
    configuration: task.configuration,
    files: task.files,
    assetModules: task.assetModules,
    virtualLibraries: loadLibraryCatalog(readDirectoryWorkspace(task.configuration)),
    entryPath,
    evaluateStructureAudit: evaluateStructureQuality,
  });
  if (world.name !== entry.entryName) {
    throw new BuildFailure('source.entry', `Entry name must match world id: ${entryPath}`, 1);
  }
  if (targets.length === 0) {
    const { warnings } = world.layOut().plan;
    return { kind: 'check-entry', productKind: 'world', entry, warnings };
  }
  const { files, warnings } = await worldGenerationFiles(world, { cache, jobs });
  return {
    warnings,
    kind: 'build-entry',
    productKind: 'world',
    metadata: {},
    targets: targets.map(({ name }) => ({ targetName: name, files })),
  };
};
