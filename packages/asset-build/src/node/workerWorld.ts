/**
 * The worker task of one world entry: it lays the world out to check it, and publishes its
 * regional generation to deliver it, so a bundle holds what a build of the world alone writes.
 *
 * Owner: asset-build/node.
 */
import { worldContent } from '../../../library/sdk/content/worldLife';
import './nodeHash';
import { readFileSync, writeFileSync } from 'node:fs';
import { Serializer, deserialize } from 'node:v8';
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
import { checkWorld, publishWorld } from './regionalBuild';
import { regionalCache } from './regionalCache';
import { sharedReader } from './sharedInput';
import { resolveWorkerCount } from './workerPool';
import type {
  PrepareStructures,
  PreparedStructures,
  StructureWorkspace,
  BuildWorldTaskInput,
  NonWorldWorkerTaskResult,
} from './workerCore';

// The pack reader owns diagnostic order and locations, even when a sibling
// has already solved a referenced structure.
const openStructures = sharedReader((source: StructureWorkspace) =>
  openWorkspace({
    ...source,
    evaluateStructureAudit: evaluateStructureQuality,
    solved: regionalCache(source.cache).solved,
  }),
);
export const prepareStructures = (task: PrepareStructures): PreparedStructures => {
  const { compile } = openStructures(task.workspace);
  let value: CompiledObject | { issues: readonly SourceFailure[] };
  try {
    value = compile(task.path);
  } catch (error) {
    const issues = sourceFailures(error);
    if (!issues) throw error;
    value = { issues };
  }
  // The default serializer can decode a grid page as a view into the
  // entire file. Give each backing store its own lifetime so a cached
  // grid cannot retain the baked mesh and its textures.
  const writer = new Serializer();
  writer.writeHeader();
  writer.writeValue(value);
  const bytes = writer.releaseBuffer();
  writeFileSync(task.destination, bytes, { flag: 'wx' });
  return { kind: task.kind, bytes: bytes.length };
};
const preparedStructure = (file?: string) => {
  if (!file) return;
  const value: CompiledObject | { issues: readonly SourceFailure[] } = deserialize(
    readFileSync(file),
  );
  if ('issues' in value) throw new SourceFailureError(value.issues);
  return value;
};

export const runBuildWorldTask = async (
  task: BuildWorldTaskInput,
  signal?: AbortSignal,
): Promise<NonWorldWorkerTaskResult> => {
  const { entry, entryPath, targets, cache } = task;
  const world = openRegionalWorld(
    {
      settings: task.settings,
      preparedStructures: (path) => preparedStructure(task.structures?.get(path)),
      solved: regionalCache(cache, signal).solved,
      configuration: task.configuration,
      files: task.files,
      assetModules: task.assetModules,
      packModules: task.packModules,
      entryPath,
      evaluateStructureAudit: evaluateStructureQuality,
    },
    worldContent(),
  );
  if (world.name !== entry.entryName) {
    throw new BuildFailure('source.entry', `Entry name must match world id: ${entryPath}`, 1);
  }
  if (targets.length === 0) {
    const warnings = await checkWorld(world, { cache, signal });
    return { kind: 'check-entry', productKind: 'world', entry, warnings };
  }
  const { warnings } = await publishWorld(task.root, world, {
    cache,
    signal,
    delivered: new Set(),
    jobs: resolveWorkerCount(Infinity),
  });
  return { kind: 'world-generation', warnings };
};
