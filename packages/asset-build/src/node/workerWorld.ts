/**
 * The worker task of one world entry: it lays the world out to check it, and publishes its
 * regional generation to deliver it, so a bundle holds what a build of the world alone writes.
 *
 * Owner: asset-build/node.
 */
import { worldContent } from '../../../library/sdk/content/worldLife';
import './nodeHash';
import { serialize, deserialize } from 'node:v8';
import {
  sourceFailures,
  SourceFailureError,
  type SourceFailure,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  type CompiledObject,
  openWorkspace,
  evaluateStructureQuality,
  openRegionalWorld,
} from '@ashfox/engine-core/exports/regional';
import { BuildFailure } from '../bundle/contract';
import { worldGenerationFiles } from './regionalBuild';
import type {
  PrepareStructures,
  PreparedStructures,
  BuildWorldTaskInput,
  NonWorldWorkerTaskResult,
} from './workerCore';

// The pack reader owns diagnostic order and locations, even when a sibling
// has already solved a referenced structure.
export const prepareStructures = (task: PrepareStructures): PreparedStructures => {
  const { compile } = openWorkspace({ ...task, evaluateStructureAudit: evaluateStructureQuality });
  const products = new Map<string, SharedArrayBuffer>();
  for (const path of task.paths) {
    let value: CompiledObject | { issues: readonly SourceFailure[] };
    try {
      value = compile(path);
    } catch (error) {
      const issues = sourceFailures(error);
      if (!issues) throw error;
      value = { issues };
    }
    const bytes = serialize(value);
    const shared = new SharedArrayBuffer(bytes.length);
    new Uint8Array(shared).set(bytes);
    products.set(path, shared);
  }
  return { kind: task.kind, products };
};
const preparedStructure = (bytes?: SharedArrayBuffer) => {
  if (!bytes) return;
  const value: CompiledObject | { issues: readonly SourceFailure[] } = deserialize(
    new Uint8Array(bytes),
  );
  if ('issues' in value) throw new SourceFailureError(value.issues);
  return value;
};

export const runBuildWorldTask = async (
  task: BuildWorldTaskInput,
  emit?: import('./workerPool').WorkerEventEmitter,
): Promise<NonWorldWorkerTaskResult> => {
  const { entry, entryPath, targets, cache } = task;
  const world = openRegionalWorld(
    {
      settings: task.settings,
      preparedStructures: (path) => preparedStructure(task.structures?.get(path)),
      configuration: task.configuration,
      files: task.files,
      assetModules: task.assetModules,
      entryPath,
      evaluateStructureAudit: evaluateStructureQuality,
    },
    worldContent(),
  );
  if (world.name !== entry.entryName) {
    throw new BuildFailure('source.entry', `Entry name must match world id: ${entryPath}`, 1);
  }
  if (targets.length === 0) {
    const { warnings } = world.layOut().plan;
    return { kind: 'check-entry', productKind: 'world', entry, warnings };
  }
  const { files, warnings } = await worldGenerationFiles(world, {
    cache,
    stage: task.stage
      ? (value) => {
          for (const target of targets) emit!(target.name, value);
        }
      : undefined,
  });
  return {
    warnings,
    kind: 'build-entry',
    productKind: 'world',
    metadata: {},
    targets: targets.map(({ name }) => ({ targetName: name, files })),
  };
};
