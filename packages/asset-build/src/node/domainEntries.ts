import { BuildFailure } from '../bundle/contract';
import { resolveDomainBuildEntry } from '../entries/table';
import type { PlannedEntry } from './entryPlan';
import { getRegisteredFullBuildExecutor, type DomainBuildExecutor } from './workerCore';

type BuildEntry = Omit<DomainBuildExecutor, 'workerModulePath'> & {
  readonly startPoolWorker: () => void;
};

const isBuildEntry = (value: unknown): value is BuildEntry =>
  typeof value === 'object' &&
  value !== null &&
  'executeWorkerTask' in value &&
  typeof value.executeWorkerTask === 'function' &&
  'startPoolWorker' in value &&
  typeof value.startPoolWorker === 'function';

/**
 * Loads the runtime executor for one asset kind via `DOMAIN_BUILD_ENTRIES`.
 * In bundled CJS mode (`dist/ashfox.cjs`), uses the pre-registered bundled executor without
 * dynamic filesystem resolution; in TS source mode, loads the exact narrow entry selected
 * by `resolveDomainBuildEntry`.
 */
export const loadDomainBuildExecutor = (kind: PlannedEntry['kind']): DomainBuildExecutor => {
  if (!__filename.endsWith('.ts')) {
    const bundled = getRegisteredFullBuildExecutor();
    if (bundled) return bundled;
  }
  const specifier = resolveDomainBuildEntry(kind);
  const workerModulePath = require.resolve(specifier);
  const loaded: unknown = require(workerModulePath);
  if (isBuildEntry(loaded)) {
    return {
      workerModulePath,
      executeWorkerTask: loaded.executeWorkerTask,
      createWorldNpcCompiler: loaded.createWorldNpcCompiler,
      createWorldStructureCompiler: loaded.createWorldStructureCompiler,
      encodeWorldTerrainArrays: loaded.encodeWorldTerrainArrays,
    };
  }
  throw new BuildFailure(
    'build.worker',
    `Build entry "${specifier}" does not export a worker executor`,
    3,
  );
};
