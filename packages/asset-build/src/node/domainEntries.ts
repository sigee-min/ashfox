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

const isDomainBuildExecutor = (value: unknown): value is DomainBuildExecutor =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { workerModulePath?: unknown }).workerModulePath === 'function' &&
  typeof (value as { executeWorkerTask?: unknown }).executeWorkerTask === 'function';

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
  const loaded: unknown = require(specifier);
  if (isDomainBuildExecutor(loaded)) return loaded;
  const fallback = getRegisteredFullBuildExecutor();
  if (fallback) return fallback;
  throw new BuildFailure(
    'build.worker',
    `Build entry "${specifier}" does not export a worker executor`,
    3,
  );
};
