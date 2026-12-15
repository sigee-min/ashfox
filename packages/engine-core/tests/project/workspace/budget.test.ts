import { workspacePackages, inputDiagnostic } from '../../../src/project/workspace/contract';
import type { WorkspaceLimitsOverride } from '../../../src/project/workspace/limits';
import assert from 'node:assert/strict';

import {
  ASHFOX_PACKAGE_FORMAT,
  ASHFOX_PACKAGE_VERSION,
  DEFAULT_WORKSPACE_LIMITS,
  type WorkspaceManifest,
} from '../../../src/project/workspace';
import { type WorkspaceReadResult } from '../../../src/project/workspace/diagnostic';
import { withWorkspaceLimits } from '../../../src/project/workspace/limits';
import { prepareCompilationSnapshot } from '../../../src/project/workspace/graph';
import { assetSource, moduleSource, packagesFixture, workspaceFixture } from './fixtures';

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

const checkPackages = (packages: unknown, override?: WorkspaceLimitsOverride) => {
  try {
    return {
      ok: true as const,
      value: workspacePackages(packages, withWorkspaceLimits(override)),
    };
  } catch (error) {
    return { ok: false as const, diagnostics: [inputDiagnostic(error)] };
  }
};

const entry = (name: string) => ({ name, path: `${name}.ashfox` });
const mod = (name: string) => ({ subpath: `./${name}`, path: `m_${name}.ashfox` });
// 1. Limits SSOT validation for maxDependencies and invalid-limit handling
assert.equal(DEFAULT_WORKSPACE_LIMITS.maxDependencies, 64);
assert.throws(() => withWorkspaceLimits({ maxDependencies: 0 }));
assert.throws(() => withWorkspaceLimits({ maxDependencies: Number.NaN }));
expectBudget(
  prepareCompilationSnapshot({}, { limits: { maxPackages: 0 } }),
  'workspace.budget.invalid',
  'manifest invalid limits',
);
// 2. Manifest packages boundary: accepted at N, rejected at N+1 before item access
const manifestAtMaxPkg = checkPackages(
  [wsPkg('zeta', pkgManifest([])), wsPkg('alpha', pkgManifest([]))],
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
  checkPackages(trappedPkgs.list, { maxPackages: 2 }),
  'workspace.budget.packages',
  'manifest over maxPackages',
);
assert.equal(trappedPkgs.reads(), 0, 'manifest packages rejected before reading items');

// 3. Manifest entries boundary: single-package and aggregate across K >= 2 packages
const aggregateEntriesOk = checkPackages(
  [wsPkg('alpha', pkgManifest([entry('b'), entry('a')])), wsPkg('beta', pkgManifest([entry('c')]))],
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
  checkPackages([wsPkg('alpha', pkgManifest(trappedEntriesSingle.list))], {
    maxEntries: 3,
  }),
  'workspace.budget.entries',
  'manifest single-package over maxEntries',
);
assert.equal(trappedEntriesSingle.reads(), 0, 'single-package entries rejected before reading');

const trappedEntriesSecond = trappedArray(2);
expectBudget(
  checkPackages(
    [
      wsPkg('alpha', pkgManifest([entry('a'), entry('b')])),
      wsPkg('beta', pkgManifest(trappedEntriesSecond.list)),
    ],
    { maxEntries: 3 },
  ),
  'workspace.budget.entries',
  'manifest aggregate over maxEntries',
);
assert.equal(trappedEntriesSecond.reads(), 0, 'second package entries rejected before reading');

// 4. Manifest modules boundary: single-package and aggregate across K >= 2 packages
const aggregateModulesOk = checkPackages(
  [
    wsPkg('alpha', pkgManifest([], [mod('b'), mod('a')])),
    wsPkg('beta', pkgManifest([], [mod('c')])),
  ],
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
  checkPackages(
    [
      wsPkg('alpha', pkgManifest([], [mod('a'), mod('b')])),
      wsPkg('beta', pkgManifest([], trappedModulesSecond.list)),
    ],
    { maxModules: 3 },
  ),
  'workspace.budget.modules',
  'manifest aggregate over maxModules',
);
assert.equal(trappedModulesSecond.reads(), 0, 'second package modules rejected before reading');

// 5. Manifest dependencies boundary
const manifestDepsOk = checkPackages(
  [
    wsPkg('alpha', pkgManifest([], [], [{ name: 'zeta' }, { name: 'beta' }])),
    wsPkg('zeta', pkgManifest([])),
    wsPkg('beta', pkgManifest([])),
  ],
  { maxDependencies: 2 },
);
assert.equal(manifestDepsOk.ok, true);
if (manifestDepsOk.ok) {
  assert.deepEqual(
    manifestDepsOk.value.packages[0]?.manifest.dependencies.map((item) => item.name),
    ['beta', 'zeta'],
  );
}
const trappedDeps = trappedArray(3);
expectBudget(
  checkPackages([wsPkg('alpha', pkgManifest([], [], trappedDeps.list))], {
    maxDependencies: 2,
  }),
  'workspace.budget.dependencies',
  'manifest over maxDependencies',
);
assert.equal(trappedDeps.reads(), 0, 'manifest dependencies rejected before reading');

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
  checkPackages(unreadableLength),
  'workspace.contract.array',
  'manifest array with unreadable length',
);
expectBudget(
  prepareCompilationSnapshot({ ...base, files: unreadableLength }),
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
  checkPackages(revokedPackages.proxy),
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
  prepareCompilationSnapshot({ ...base, manifest: manifestOverEntries }),
  'workspace.budget.entries',
  'default prepareCompilationSnapshot over maxEntries',
);
assert.equal(defaultOverEntries.reads(), 0, 'default >256 entries rejected before conversion');

const defaultOverDeps = trappedArray(DEFAULT_WORKSPACE_LIMITS.maxDependencies + 1);
expectBudget(
  prepareCompilationSnapshot({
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
  'default prepareCompilationSnapshot over maxDependencies',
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
};

const exactLimits = {
  maxPackages: 3,
  maxEntries: 3,
  maxModules: 3,
  maxDependencies: 2,
  maxFiles: 6,
};
const openedCanonical = prepareCompilationSnapshot(canonical, { limits: exactLimits });
const openedShuffled = prepareCompilationSnapshot(shuffled, { limits: exactLimits });
assert.equal(openedCanonical.ok, true);
assert.equal(openedShuffled.ok, true);
if (openedCanonical.ok && openedShuffled.ok) {
  assert.deepEqual(openedShuffled.value, openedCanonical.value);
  assert.equal(openedShuffled.value.workspaceHash, openedCanonical.value.workspaceHash);
}

console.log('workspace schema array budget and canonical parity checks ok');
