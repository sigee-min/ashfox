import { encodeTerrainLayer } from './terrainEncodeWorker';
import { runGroundTask } from '../bundle/regional/gate';
import { runRegionalTileTask } from './regionalTileTask';
import {
  createWorker,
  type WorkerTaskInput,
  type DomainBuildExecutor,
  soundBuild,
  registerFullBuildExecutor,
} from './workerCore';
import { modelBuild, spriteBuild, structureBuild } from './workerNonWorld';
import { registerPoolWorkerPath } from './workerPool';
import { vfxBuild } from './workerVfx';
import { prepareStructures, runBuildWorldTask } from './workerWorld';
import { runEncodeStructureArchetypeTask } from './regionalArchetype';

export type { TargetExportSpec, TargetOutput } from './workerCore';

export const { executeWorkerTask, startPoolWorker } = createWorker<WorkerTaskInput>({
  ...modelBuild,
  ...spriteBuild,
  ...structureBuild,
  ...soundBuild,
  ...vfxBuild,
  'prepare-structures': prepareStructures,
  'build-world': runBuildWorldTask,
  'encode-layer': encodeTerrainLayer,
  'encode-structure-archetype': runEncodeStructureArchetypeTask,
  'build-regional-tile': runRegionalTileTask,
  'check-regional-ground': runGroundTask,
});

if (__filename !== '[worker eval]') registerPoolWorkerPath(__filename);

registerFullBuildExecutor({
  workerModulePath: __filename,
  executeWorkerTask: executeWorkerTask as DomainBuildExecutor['executeWorkerTask'],
});
