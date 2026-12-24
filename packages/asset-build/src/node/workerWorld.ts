/**
 * The worker task of one world entry: it lays the world out to check it, and publishes its
 * regional generation to deliver it, so a bundle holds what a build of the world alone writes.
 *
 * Owner: asset-build/node.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import './nodeHash';
import { evaluateStructureQuality, openRegionalWorld } from '@ashfox/engine-core/exports/regional';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact } from '../bundle/contract';
import { publishWorld } from './regionalBuild';
import { loadBundledStdLibrary } from './stdlib';
import type { BuildWorldTaskInput, NonWorldWorkerTaskResult } from './workerCore';

const filesUnder = (root: string, directory = ''): readonly Artifact[] =>
  fs
    .readdirSync(path.join(root, directory), { withFileTypes: true })
    .sort((a, b) => compareText(a.name, b.name))
    .flatMap((entry) => {
      const name = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return filesUnder(root, name);
      // A small file is read into a shared pool; a copy owns its bytes and can be handed over.
      return [{ path: name, bytes: new Uint8Array(fs.readFileSync(path.join(root, name))) }];
    });

export const runBuildWorldTask = async (
  task: BuildWorldTaskInput,
): Promise<NonWorldWorkerTaskResult> => {
  const { entry, entryPath, targets, cache, tileWorkers: jobs } = task;
  const world = openRegionalWorld({
    settings: task.settings,
    configuration: task.configuration,
    files: task.files,
    virtualLibraries: loadBundledStdLibrary(),
    entryPath,
    evaluateStructureAudit: evaluateStructureQuality,
  });
  if (world.name !== entry.entryName) {
    throw new BuildFailure('source.entry', `Entry name must match world id: ${entryPath}`, 1);
  }
  if (targets.length === 0) {
    world.layOut();
    return { kind: 'check-entry', productKind: 'world', entry };
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-'));
  try {
    // Every declared entry is checked by its own task, so a placed file is not gated here.
    await publishWorld(root, world, { delivered: new Set(), cache, jobs });
    const files = filesUnder(root);
    return {
      kind: 'build-entry',
      productKind: 'world',
      metadata: {},
      targets: targets.map(({ name }) => ({ targetName: name, files })),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
