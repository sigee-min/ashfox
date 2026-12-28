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
import { runBuildWorldTask } from './workerWorld';

export type { TargetExportSpec, TargetOutput } from './workerCore';

export const { executeWorkerTask, startPoolWorker } = createWorker<WorkerTaskInput>({
  ...modelBuild,
  ...spriteBuild,
  ...structureBuild,
  ...soundBuild,
  ...vfxBuild,
  'build-world': runBuildWorldTask,
  'build-regional-tile': runRegionalTileTask,
  'check-regional-ground': runGroundTask,
});

if (__filename !== '[worker eval]') registerPoolWorkerPath(__filename);

registerFullBuildExecutor({
  workerModulePath: __filename,
  executeWorkerTask: executeWorkerTask as DomainBuildExecutor['executeWorkerTask'],
});
