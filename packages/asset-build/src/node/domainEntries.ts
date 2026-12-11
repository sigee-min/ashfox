import { BuildFailure } from '../bundle/contract';
import { selectBundleBuildEntry } from '../entries/table';
import { getRegisteredFullBuildExecutor, type DomainBuildExecutor } from './workerCore';

export {
  DOMAIN_BUILD_ENTRIES,
  DOMAIN_NAME_TO_KIND,
  FULL_PUBLIC_BUILD_ENTRY,
  FULL_PUBLIC_ENGINE_ENTRY,
  resolveDomainBuildEntry,
  selectBundleBuildEntry,
  type DomainBuildKind,
} from '../entries/table';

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
 * Loads the runtime executor for `kinds` via `DOMAIN_BUILD_ENTRIES`.
 * In bundled CJS mode (`dist/ashfox.cjs`), uses the pre-registered bundled executor without
 * dynamic filesystem resolution; in TS source mode, loads the exact narrow entry selected
 * by `selectBundleBuildEntry`.
 */
export const loadDomainBuildExecutor = (kinds: readonly string[]): DomainBuildExecutor => {
  if (!__filename.endsWith('.ts')) {
    const bundled = getRegisteredFullBuildExecutor();
    if (bundled) return bundled;
  }
  const specifier = selectBundleBuildEntry(kinds);
  const workerModulePath = require.resolve(specifier);
  const loaded: unknown = require(workerModulePath);
  if (isBuildEntry(loaded)) {
    return {
      workerModulePath,
      executeWorkerTask: loaded.executeWorkerTask,
      createWorldNpcCompiler: loaded.createWorldNpcCompiler,
    };
  }
  throw new BuildFailure(
    'build.worker',
    `Build entry "${specifier}" does not export a worker executor`,
    3,
  );
};
