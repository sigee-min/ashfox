import assert from 'node:assert/strict';

import {
  ASHFOX_LOCK_FORMAT,
  ASHFOX_LOCK_VERSION,
  ASHFOX_PACKAGE_FORMAT,
  ASHFOX_PACKAGE_VERSION,
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  DEFAULT_WORKSPACE_LIMITS,
  computeWorkspaceHash,
  readWorkspaceLock,
  readWorkspaceManifest,
  type WorkspaceManifest,
} from '../../../src/project/workspace';
import { type WorkspaceReadResult } from '../../../src/project/workspace/diagnostic';
import { withWorkspaceLimits } from '../../../src/project/workspace/limits';
import { readAuthoredAssetWorkspace } from '../../../src/project/workspace/reader';
import { assetSource, moduleSource, packagesFixture, workspaceFixture } from './fixtures';

const DIGEST_A = `sha256:${'a'.repeat(64)}` as const;
const DIGEST_B = `sha256:${'b'.repeat(64)}` as const;

const expectBudget = <T>(result: WorkspaceReadResult<T>, code: string, label: string): void => {
  assert.equal(result.ok, false, `${label}: expected rejection`);
  if (!result.ok) {
    assert.equal(result.diagnostics[0]?.code, code, `${label}: unexpected diagnostic code`);
  }
};

const trappedArray = (length: number): { readonly list: unknown[]; reads: () => number } => {
  let count = 0;
  const list = new Array<unknown>(length);
  for (let index = 0; index < length; index += 1) {
    Object.defineProperty(list, index, {
      enumerable: true,
      configurable: true,
      get() {
        count += 1;
        return { invalid: true };
      },
    });
  }
  return { list, reads: () => count };
};

const pkgManifest = (
  entries: unknown,
  modules: unknown = [],
  dependencies: unknown = [],
): Record<string, unknown> => ({
  format: ASHFOX_PACKAGE_FORMAT,
  version: ASHFOX_PACKAGE_VERSION,
  entries,
  modules,
  dependencies,
});

const wsPkg = (name: string, manifest: Record<string, unknown>): Record<string, unknown> => ({
  name,
  root: name,
  manifest,
});

const lockedPkg = (
  name: string,
  manifest: Record<string, unknown>,
  files: unknown,
  dependencies: unknown = [],
): Record<string, unknown> => ({
  name,
  source: 'workspace',
  digest: null,
  root: name,
  manifest,
  contentHash: DIGEST_A,
  manifestHash: DIGEST_B,
  files,
  interfaceHash: DIGEST_A,
  dependencies,
});

const rawManifest = (packages: unknown): Record<string, unknown> => ({
  format: ASHFOX_WORKSPACE_FORMAT,
  version: ASHFOX_WORKSPACE_VERSION,
  packages,
});

const rawLock = (packages: unknown): Record<string, unknown> => ({
  format: ASHFOX_LOCK_FORMAT,
  version: ASHFOX_LOCK_VERSION,
  compilerFingerprint: ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  packages,
});

const entry = (name: string) => ({ name, path: `${name}.ashfox` });
const mod = (name: string) => ({ subpath: `./${name}`, path: `m_${name}.ashfox` });
const lockFile = (path: string) => ({ path, contentHash: DIGEST_A });
const lockDep = (name: string) => ({ name, contentHash: DIGEST_A, interfaceHash: DIGEST_B });

// 1. Limits SSOT validation for maxDependencies and invalid-limit handling
assert.equal(DEFAULT_WORKSPACE_LIMITS.maxDependencies, 64);
assert.throws(() => withWorkspaceLimits({ maxDependencies: 0 }));
assert.throws(() => withWorkspaceLimits({ maxDependencies: Number.NaN }));
expectBudget(
  readWorkspaceManifest(rawManifest([]), { maxPackages: 0 }),
  'workspace.budget.invalid',
  'manifest invalid limits',
);
expectBudget(
  readWorkspaceLock(rawLock([]), { maxDependencies: 0 }),
  'workspace.budget.invalid',
  'lock invalid limits',
);

// 2. Manifest packages boundary: accepted at N, rejected at N+1 before item access
const manifestAtMaxPkg = readWorkspaceManifest(
  rawManifest([wsPkg('zeta', pkgManifest([])), wsPkg('alpha', pkgManifest([]))]),
  { maxPackages: 2 },
);
assert.equal(manifestAtMaxPkg.ok, true);
if (manifestAtMaxPkg.ok) {
  assert.deepEqual(
    manifestAtMaxPkg.value.packages.map((pkg) => pkg.name),
    ['alpha', 'zeta'],
  );
}
const trappedPkgs = trappedArray(3);
expectBudget(
  readWorkspaceManifest(rawManifest(trappedPkgs.list), { maxPackages: 2 }),
  'workspace.budget.packages',
  'manifest over maxPackages',
);
assert.equal(trappedPkgs.reads(), 0, 'manifest packages rejected before reading items');

// 3. Manifest entries boundary: single-package and aggregate across K >= 2 packages
const aggregateEntriesOk = readWorkspaceManifest(
  rawManifest([
    wsPkg('alpha', pkgManifest([entry('b'), entry('a')])),
    wsPkg('beta', pkgManifest([entry('c')])),
  ]),
  { maxEntries: 3 },
);
assert.equal(aggregateEntriesOk.ok, true);
if (aggregateEntriesOk.ok) {
  assert.deepEqual(
    aggregateEntriesOk.value.packages[0]?.manifest.entries.map((item) => item.name),
    ['a', 'b'],
  );
}
const trappedEntriesSingle = trappedArray(4);
expectBudget(
  readWorkspaceManifest(rawManifest([wsPkg('alpha', pkgManifest(trappedEntriesSingle.list))]), {
    maxEntries: 3,
  }),
  'workspace.budget.entries',
  'manifest single-package over maxEntries',
);
assert.equal(trappedEntriesSingle.reads(), 0, 'single-package entries rejected before reading');

const trappedEntriesSecond = trappedArray(2);
expectBudget(
  readWorkspaceManifest(
    rawManifest([
      wsPkg('alpha', pkgManifest([entry('a'), entry('b')])),
      wsPkg('beta', pkgManifest(trappedEntriesSecond.list)),
    ]),
    { maxEntries: 3 },
  ),
  'workspace.budget.entries',
  'manifest aggregate over maxEntries',
);
assert.equal(trappedEntriesSecond.reads(), 0, 'second package entries rejected before reading');

// 4. Manifest modules boundary: single-package and aggregate across K >= 2 packages
const aggregateModulesOk = readWorkspaceManifest(
  rawManifest([
    wsPkg('alpha', pkgManifest([], [mod('b'), mod('a')])),
    wsPkg('beta', pkgManifest([], [mod('c')])),
  ]),
  { maxModules: 3 },
);
assert.equal(aggregateModulesOk.ok, true);
if (aggregateModulesOk.ok) {
  assert.deepEqual(
    aggregateModulesOk.value.packages[0]?.manifest.modules.map((item) => item.subpath),
    ['./a', './b'],
  );
}
const trappedModulesSecond = trappedArray(2);
expectBudget(
  readWorkspaceManifest(
    rawManifest([
      wsPkg('alpha', pkgManifest([], [mod('a'), mod('b')])),
      wsPkg('beta', pkgManifest([], trappedModulesSecond.list)),
    ]),
    { maxModules: 3 },
  ),
  'workspace.budget.modules',
  'manifest aggregate over maxModules',
);
assert.equal(trappedModulesSecond.reads(), 0, 'second package modules rejected before reading');

// 5. Manifest dependencies boundary
const manifestDepsOk = readWorkspaceManifest(
  rawManifest([wsPkg('alpha', pkgManifest([], [], [{ name: 'zeta' }, { name: 'a' }]))]),
  { maxDependencies: 2 },
);
assert.equal(manifestDepsOk.ok, true);
if (manifestDepsOk.ok) {
  assert.deepEqual(
    manifestDepsOk.value.packages[0]?.manifest.dependencies.map((item) => item.name),
    ['a', 'zeta'],
  );
}
const trappedDeps = trappedArray(3);
expectBudget(
  readWorkspaceManifest(rawManifest([wsPkg('alpha', pkgManifest([], [], trappedDeps.list))]), {
    maxDependencies: 2,
  }),
  'workspace.budget.dependencies',
  'manifest over maxDependencies',
);
assert.equal(trappedDeps.reads(), 0, 'manifest dependencies rejected before reading');

// 6. Lock packages, embedded entries/modules, lock files (aggregate), and lock dependencies
const lockAtMax = readWorkspaceLock(
  rawLock([
    lockedPkg(
      'zeta',
      pkgManifest([entry('z')], [mod('z')]),
      [lockFile('zeta/z.ashfox')],
      [lockDep('beta'), lockDep('alpha')],
    ),
    lockedPkg('alpha', pkgManifest([entry('b'), entry('a')], [mod('b'), mod('a')]), [
      lockFile('alpha/b.ashfox'),
      lockFile('alpha/a.ashfox'),
    ]),
  ]),
  { maxPackages: 2, maxEntries: 3, maxModules: 3, maxFiles: 3, maxDependencies: 2 },
);
assert.equal(lockAtMax.ok, true);
if (lockAtMax.ok) {
  assert.deepEqual(
    lockAtMax.value.packages.map((pkg) => pkg.name),
    ['alpha', 'zeta'],
  );
  assert.deepEqual(
    lockAtMax.value.packages[0]?.files.map((item) => item.path),
    ['alpha/a.ashfox', 'alpha/b.ashfox'],
  );
  assert.deepEqual(
    lockAtMax.value.packages[1]?.dependencies.map((item) => item.name),
    ['alpha', 'beta'],
  );
}

const trappedLockPkgs = trappedArray(3);
expectBudget(
  readWorkspaceLock(rawLock(trappedLockPkgs.list), { maxPackages: 2 }),
  'workspace.budget.packages',
  'lock over maxPackages',
);
assert.equal(trappedLockPkgs.reads(), 0, 'lock packages rejected before reading');

const trappedLockEntries = trappedArray(2);
expectBudget(
  readWorkspaceLock(
    rawLock([
      lockedPkg('alpha', pkgManifest([entry('a'), entry('b')]), []),
      lockedPkg('beta', pkgManifest(trappedLockEntries.list), []),
    ]),
    { maxEntries: 3 },
  ),
  'workspace.budget.entries',
  'lock aggregate over maxEntries',
);
assert.equal(trappedLockEntries.reads(), 0, 'lock embedded entries rejected before reading');

const trappedLockModules = trappedArray(2);
expectBudget(
  readWorkspaceLock(
    rawLock([
      lockedPkg('alpha', pkgManifest([], [mod('a'), mod('b')]), []),
      lockedPkg('beta', pkgManifest([], trappedLockModules.list), []),
    ]),
    { maxModules: 3 },
  ),
  'workspace.budget.modules',
  'lock aggregate over maxModules',
);
assert.equal(trappedLockModules.reads(), 0, 'lock embedded modules rejected before reading');

const trappedLockFiles = trappedArray(2);
expectBudget(
  readWorkspaceLock(
    rawLock([
      lockedPkg('alpha', pkgManifest([]), [lockFile('alpha/a.ashfox'), lockFile('alpha/b.ashfox')]),
      lockedPkg('beta', pkgManifest([]), trappedLockFiles.list),
    ]),
    { maxFiles: 3 },
  ),
  'workspace.budget.files',
  'lock aggregate over maxFiles',
);
assert.equal(trappedLockFiles.reads(), 0, 'lock files rejected before reading');

const trappedLockDeps = trappedArray(3);
expectBudget(
  readWorkspaceLock(rawLock([lockedPkg('alpha', pkgManifest([]), [], trappedLockDeps.list)]), {
    maxDependencies: 2,
  }),
  'workspace.budget.dependencies',
  'lock over maxDependencies',
);
assert.equal(trappedLockDeps.reads(), 0, 'lock dependencies rejected before reading');

// 7. End-to-end readAuthoredAssetWorkspace rejects oversized default arrays before conversion
const base = workspaceFixture([{ path: 'dragon/main.ashfox', source: assetSource('main') }]);
let enumerations = 0;
const unreadableLength = new Proxy([], {
  get(target, key, receiver) {
    if (key === 'length') throw new Error('Array length unavailable');
    return Reflect.get(target, key, receiver);
  },
  ownKeys(target) {
    enumerations += 1;
    return Reflect.ownKeys(target);
  },
});
expectBudget(
  readWorkspaceManifest(rawManifest(unreadableLength)),
  'workspace.contract.array',
  'manifest array with unreadable length',
);
expectBudget(
  readWorkspaceLock(rawLock(unreadableLength)),
  'workspace.contract.array',
  'lock array with unreadable length',
);
expectBudget(
  readAuthoredAssetWorkspace({ ...base, files: unreadableLength }),
  'workspace.contract.array',
  'workspace files with unreadable length',
);
assert.equal(enumerations, 0);

const revokedPackages = Proxy.revocable([], {
  get(target, key, receiver) {
    const value = Reflect.get(target, key, receiver);
    if (key === 'length') revokedPackages.revoke();
    return value;
  },
});
expectBudget(
  readWorkspaceManifest(rawManifest(revokedPackages.proxy)),
  'workspace.contract.array',
  'manifest packages revoked during the length read',
);

const defaultOverEntries = trappedArray(DEFAULT_WORKSPACE_LIMITS.maxEntries + 1);
const manifestOverEntries: WorkspaceManifest = {
  ...base.manifest,
  packages: [
    {
      ...base.manifest.packages[0]!,
      manifest: {
        ...base.manifest.packages[0]!.manifest,
        entries: defaultOverEntries.list as never,
      },
    },
  ],
};
expectBudget(
  readAuthoredAssetWorkspace({ ...base, manifest: manifestOverEntries }),
  'workspace.budget.entries',
  'default readAuthoredAssetWorkspace over maxEntries',
);
assert.equal(defaultOverEntries.reads(), 0, 'default >256 entries rejected before conversion');

const defaultOverDeps = trappedArray(DEFAULT_WORKSPACE_LIMITS.maxDependencies + 1);
expectBudget(
  readAuthoredAssetWorkspace({
    ...base,
    manifest: {
      ...base.manifest,
      packages: [
        {
          ...base.manifest.packages[0]!,
          manifest: {
            ...base.manifest.packages[0]!.manifest,
            dependencies: defaultOverDeps.list as never,
          },
        },
      ],
    },
  }),
  'workspace.budget.dependencies',
  'default readAuthoredAssetWorkspace over maxDependencies',
);
assert.equal(defaultOverDeps.reads(), 0, 'default >64 dependencies rejected before conversion');

// 8. Canonical ordering and hash parity across shuffled valid multi-package workspaces (K = 3)
const canonical = packagesFixture([
  {
    name: 'alpha',
    root: 'alpha',
    entries: [{ name: 'main', path: 'main.ashfox' }],
    modules: [{ subpath: './shared', path: 'shared.ashfox' }],
    files: [
      { path: 'alpha/main.ashfox', source: assetSource('alpha_main') },
      { path: 'alpha/shared.ashfox', source: moduleSource('alpha_shared', [], true) },
    ],
  },
  {
    name: 'beta',
    root: 'beta',
    entries: [{ name: 'main', path: 'main.ashfox' }],
    modules: [{ subpath: './shared', path: 'shared.ashfox' }],
    files: [
      { path: 'beta/main.ashfox', source: assetSource('beta_main') },
      { path: 'beta/shared.ashfox', source: moduleSource('beta_shared', [], true) },
    ],
  },
  {
    name: 'gamma',
    root: 'gamma',
    entries: [{ name: 'main', path: 'main.ashfox' }],
    modules: [{ subpath: './local', path: 'local.ashfox' }],
    dependencies: ['alpha', 'beta'],
    files: [
      { path: 'gamma/main.ashfox', source: assetSource('gamma_main') },
      { path: 'gamma/local.ashfox', source: moduleSource('gamma_local') },
    ],
  },
]);

const shuffled = {
  files: [...canonical.files].reverse(),
  manifest: {
    ...canonical.manifest,
    packages: [...canonical.manifest.packages].reverse().map((pkg) => ({
      ...pkg,
      manifest: {
        ...pkg.manifest,
        entries: [...pkg.manifest.entries].reverse(),
        modules: [...pkg.manifest.modules].reverse(),
        dependencies: [...pkg.manifest.dependencies].reverse(),
      },
    })),
  },
  lock: {
    ...canonical.lock,
    packages: [...canonical.lock.packages].reverse().map((pkg) => ({
      ...pkg,
      manifest: {
        ...pkg.manifest,
        entries: [...pkg.manifest.entries].reverse(),
        modules: [...pkg.manifest.modules].reverse(),
        dependencies: [...pkg.manifest.dependencies].reverse(),
      },
      files: [...pkg.files].reverse(),
      dependencies: [...pkg.dependencies].reverse(),
    })),
  },
};

const exactLimits = {
  maxPackages: 3,
  maxEntries: 3,
  maxModules: 3,
  maxDependencies: 2,
  maxFiles: 6,
};
const openedCanonical = readAuthoredAssetWorkspace(canonical, { limits: exactLimits });
const openedShuffled = readAuthoredAssetWorkspace(shuffled, { limits: exactLimits });
assert.equal(openedCanonical.ok, true);
assert.equal(openedShuffled.ok, true);
if (openedCanonical.ok && openedShuffled.ok) {
  assert.deepEqual(openedShuffled.value, openedCanonical.value);
  assert.equal(
    computeWorkspaceHash(openedShuffled.value),
    computeWorkspaceHash(openedCanonical.value),
  );
}

console.log('workspace schema array budget and canonical parity checks ok');
