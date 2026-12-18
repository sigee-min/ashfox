import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ASHFOX_PACKAGE_FORMAT,
  ASHFOX_PACKAGE_VERSION,
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  DEFAULT_WORKSPACE_LIMITS,
  resolveWorkspaceEntry,
  type AuthoredAssetWorkspace,
  type WorkspaceFile,
  type WorkspaceManifest,
} from '../../../src/project/workspace';
import { readDirectoryWorkspace } from '../../../src/project/directory/read';
import { SpriteInputError } from '../../../src/project/sprite/contract';
import { SettingsInputError, resolveSettings, validateSettingsLayer } from '../../../src/settings';
import { inputDiagnostic, workspacePackages } from '../../../src/project/workspace/contract';
import type { WorkspaceReadResult } from '../../../src/project/workspace/diagnostic';
import {
  prepareCompilationSnapshot,
  resolveCompilationEntries,
  resolveWorkspaceEntryCompilation,
  resolveWorkspaceEntryCompilationFromSnapshot,
  type ResolveWorkspaceEntryOptions,
} from '../../../src/project/workspace/graph';
import {
  withWorkspaceLimits,
  type WorkspaceLimitsOverride,
} from '../../../src/project/workspace/limits';
import { normalizeLogicalPath } from '../../../src/project/workspace/path';
import {
  assetSource,
  moduleSource,
  packagesFixture,
  validateWorkspaceEntries,
  workspaceFixture,
} from './fixtures';

const expectFail = <T>(
  result: WorkspaceReadResult<T>,
  code: string,
  label: string,
  single = false,
): void => {
  assert.equal(result.ok, false, `${label}: expected rejection`);
  if (!result.ok) {
    if (single) assert.equal(result.diagnostics.length, 1, `${label}: expected single diagnostic`);
    assert.equal(result.diagnostics[0]?.code, code, `${label}: unexpected diagnostic code`);
  }
};

const trappedArray = (length: number): { readonly list: unknown[]; reads: () => number } => {
  let count = 0;
  const list = new Array<unknown>(length);
  for (let i = 0; i < length; i += 1) {
    Object.defineProperty(list, i, {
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

const pkgManifest = (entries: unknown, modules: unknown = [], dependencies: unknown = []) => ({
  format: ASHFOX_PACKAGE_FORMAT,
  version: ASHFOX_PACKAGE_VERSION,
  entries,
  modules,
  dependencies,
});
const wsPkg = (name: string, manifest: Record<string, unknown>) => ({ name, root: name, manifest });
const checkPackages = (packages: unknown, override?: WorkspaceLimitsOverride) => {
  try {
    return { ok: true as const, value: workspacePackages(packages, withWorkspaceLimits(override)) };
  } catch (error) {
    return { ok: false as const, diagnostics: [inputDiagnostic(error)] };
  }
};
const entry = (name: string) => ({ name, path: `${name}.ashfox` });
const mod = (name: string) => ({ subpath: `./${name}`, path: `m_${name}.ashfox` });
const endpoint = (name: string) => `dragon:dragon/${name}.ashfox`;
const df = (name: string, source: string): WorkspaceFile => ({
  path: `dragon/${name}.ashfox`,
  source,
});
const dmod = (name: string) => ({ subpath: `./${name}`, path: `${name}.ashfox` });
const sel = (entryName = 'main', packageName = 'dragon') => ({ packageName, entryName });
const resolveEntry = (w: AuthoredAssetWorkspace, opts?: ResolveWorkspaceEntryOptions) =>
  resolveWorkspaceEntry(w, sel(), opts);
const resolveComp = (
  w: AuthoredAssetWorkspace,
  entryName = 'main',
  opts?: ResolveWorkspaceEntryOptions,
) => resolveWorkspaceEntryCompilation(w, sel(entryName), opts);

// 1. Contract readers, authority hash, path normalization, and limits validation.
{
  const source = assetSource('main');
  const ws = workspaceFixture([df('main', source)]);
  const opened = prepareCompilationSnapshot(ws);
  assert.ok(opened.ok, opened.ok ? '' : opened.diagnostics[0]?.message);
  assert.ok(Object.isFrozen(opened.value) && Object.isFrozen(opened.value.workspace.files));

  for (const invalid of [
    { ...ws, manifest: { ...ws.manifest, extra: true } },
    { ...ws, lock: {} },
    { ...ws, files: [df('main', 'bad\uD800')] },
    { ...ws, files: [df('main', source), { path: 'dragon/MAIN.ashfox', source }] },
  ]) {
    assert.equal(prepareCompilationSnapshot(invalid).ok, false);
  }
  for (const changed of [
    prepareCompilationSnapshot({ ...ws, files: [df('main', source + '\n')] }),
    prepareCompilationSnapshot({
      ...ws,
      manifest: {
        ...ws.manifest,
        packages: ws.manifest.packages.map((p) => ({ ...p, name: 'other' })),
      },
    }),
  ]) {
    assert.ok(changed.ok);
    assert.notEqual(changed.value.workspaceHash, opened.value.workspaceHash);
  }

  const missingDep = prepareCompilationSnapshot({
    ...ws,
    manifest: {
      ...ws.manifest,
      packages: ws.manifest.packages.map((p) => ({
        ...p,
        manifest: { ...p.manifest, dependencies: [{ name: 'missing' }] },
      })),
    },
  });
  expectFail(missingDep, 'workspace.package.dependency_missing', 'missing dependency');
  if (!missingDep.ok) assert.equal(missingDep.diagnostics[0]?.source?.packageName, 'dragon');

  for (const limits of [
    { maxSourceBytes: source.length - 1 },
    { maxSourceCodeUnits: source.length - 1 },
    { maxPathCodeUnits: 5 },
  ]) {
    assert.equal(prepareCompilationSnapshot(ws, { limits }).ok, false);
  }
  for (const badPath of [
    '../escape.ashfox',
    '/absolute.ashfox',
    'a//b.ashfox',
    'a/./b.ashfox',
    'a/../b.ashfox',
    'a\\b.ashfox',
    'a%2Fb.ashfox',
    'e\u0301.ashfox',
    'bad\uD800.ashfox',
  ]) {
    assert.throws(() => normalizeLogicalPath(badPath), badPath);
  }
  assert.equal(new TextDecoder().decode(new TextEncoder().encode('용')), '용');
  assert.equal(DEFAULT_WORKSPACE_LIMITS.maxDependencies, 64);
  for (const bad of [
    { maxFiles: Number.NaN },
    { maxFiles: Number.POSITIVE_INFINITY },
    { maxFiles: 0 },
    { maxDependencies: 0 },
    { maxDependencies: Number.NaN },
  ]) {
    assert.throws(() => withWorkspaceLimits(bad));
  }
  expectFail(
    prepareCompilationSnapshot({}, { limits: { maxPackages: 0 } }),
    'workspace.budget.invalid',
    'invalid limits',
  );
}

// 2. Schema array budgets (pre-read rejection), adversarial proxies, and canonical parity.
{
  const okPkgs = checkPackages([wsPkg('zeta', pkgManifest([])), wsPkg('alpha', pkgManifest([]))], {
    maxPackages: 2,
  });
  assert.ok(okPkgs.ok);
  assert.deepEqual(
    okPkgs.value.packages.map((p) => p.name),
    ['alpha', 'zeta'],
  );

  const okEntries = checkPackages(
    [
      wsPkg('alpha', pkgManifest([entry('b'), entry('a')])),
      wsPkg('beta', pkgManifest([entry('c')])),
    ],
    { maxEntries: 3 },
  );
  assert.ok(okEntries.ok);
  assert.deepEqual(
    okEntries.value.packages[0]?.manifest.entries.map((i) => i.name),
    ['a', 'b'],
  );

  const okModules = checkPackages(
    [
      wsPkg('alpha', pkgManifest([], [mod('b'), mod('a')])),
      wsPkg('beta', pkgManifest([], [mod('c')])),
    ],
    { maxModules: 3 },
  );
  assert.ok(okModules.ok);
  assert.deepEqual(
    okModules.value.packages[0]?.manifest.modules.map((i) => i.subpath),
    ['./a', './b'],
  );

  const okDeps = checkPackages(
    [
      wsPkg('alpha', pkgManifest([], [], [{ name: 'zeta' }, { name: 'beta' }])),
      wsPkg('zeta', pkgManifest([])),
      wsPkg('beta', pkgManifest([])),
    ],
    { maxDependencies: 2 },
  );
  assert.ok(okDeps.ok);
  assert.deepEqual(
    okDeps.value.packages[0]?.manifest.dependencies.map((i) => i.name),
    ['beta', 'zeta'],
  );

  const trapCases: readonly [
    string,
    (l: unknown[]) => unknown,
    WorkspaceLimitsOverride,
    string,
    number,
  ][] = [
    ['packages', (l) => l, { maxPackages: 2 }, 'workspace.budget.packages', 3],
    [
      'single entries',
      (l) => [wsPkg('a', pkgManifest(l))],
      { maxEntries: 3 },
      'workspace.budget.entries',
      4,
    ],
    [
      'agg entries',
      (l) => [wsPkg('a', pkgManifest([entry('a'), entry('b')])), wsPkg('b', pkgManifest(l))],
      { maxEntries: 3 },
      'workspace.budget.entries',
      2,
    ],
    [
      'agg modules',
      (l) => [wsPkg('a', pkgManifest([], [mod('a'), mod('b')])), wsPkg('b', pkgManifest([], l))],
      { maxModules: 3 },
      'workspace.budget.modules',
      2,
    ],
    [
      'deps',
      (l) => [wsPkg('a', pkgManifest([], [], l))],
      { maxDependencies: 2 },
      'workspace.budget.dependencies',
      3,
    ],
  ];
  for (const [label, build, limits, code, size] of trapCases) {
    const trapped = trappedArray(size);
    expectFail(checkPackages(build(trapped.list), limits), code, label);
    assert.equal(trapped.reads(), 0, `${label}: zero reads`);
  }

  const base = workspaceFixture([df('main', assetSource('main'))]);
  let enumerations = 0;
  const unreadable = new Proxy([], {
    get(target, key, receiver) {
      if (key === 'length') throw new Error('Array length unavailable');
      return Reflect.get(target, key, receiver);
    },
    ownKeys(target) {
      enumerations += 1;
      return Reflect.ownKeys(target);
    },
  });
  expectFail(checkPackages(unreadable), 'workspace.contract.array', 'unreadable packages');
  expectFail(
    prepareCompilationSnapshot({ ...base, files: unreadable }),
    'workspace.contract.array',
    'unreadable files',
  );
  assert.equal(enumerations, 0);

  const revoked = Proxy.revocable([], {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key === 'length') revoked.revoke();
      return value;
    },
  });
  expectFail(checkPackages(revoked.proxy), 'workspace.contract.array', 'revoked packages');

  for (const [field, limit, code] of [
    ['entries', DEFAULT_WORKSPACE_LIMITS.maxEntries, 'workspace.budget.entries'],
    ['dependencies', DEFAULT_WORKSPACE_LIMITS.maxDependencies, 'workspace.budget.dependencies'],
  ] as const) {
    const trapped = trappedArray(limit + 1);
    const manifest: WorkspaceManifest = {
      ...base.manifest,
      packages: [
        {
          ...base.manifest.packages[0]!,
          manifest: { ...base.manifest.packages[0]!.manifest, [field]: trapped.list as never },
        },
      ],
    };
    expectFail(prepareCompilationSnapshot({ ...base, manifest }), code, `default over ${field}`);
    assert.equal(trapped.reads(), 0);
  }

  const canonical = packagesFixture([
    {
      name: 'alpha',
      root: 'alpha',
      entries: [entry('main')],
      modules: [{ subpath: './shared', path: 'shared.ashfox' }],
      files: [
        { path: 'alpha/main.ashfox', source: assetSource('alpha_main') },
        { path: 'alpha/shared.ashfox', source: moduleSource('alpha_shared', [], true) },
      ],
    },
    {
      name: 'beta',
      root: 'beta',
      entries: [entry('main')],
      modules: [{ subpath: './shared', path: 'shared.ashfox' }],
      files: [
        { path: 'beta/main.ashfox', source: assetSource('beta_main') },
        { path: 'beta/shared.ashfox', source: moduleSource('beta_shared', [], true) },
      ],
    },
    {
      name: 'gamma',
      root: 'gamma',
      entries: [entry('main')],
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
  const exact = { maxPackages: 3, maxEntries: 3, maxModules: 3, maxDependencies: 2, maxFiles: 6 };
  const a = prepareCompilationSnapshot(canonical, { limits: exact });
  const b = prepareCompilationSnapshot(shuffled, { limits: exact });
  assert.ok(a.ok && b.ok);
  assert.deepEqual(b.value, a.value);
  assert.equal(b.value.workspaceHash, a.value.workspaceHash);
}

// 3. Graph resolution, cycles, import depth/edges, duplicate aliases, and no-flood gates.
{
  const makeGraphWs = (utilName: string, otherName: string) =>
    workspaceFixture(
      [
        df('main', assetSource('main', ['./util.ashfox'])),
        df('util', moduleSource(utilName)),
        df('other', assetSource(otherName)),
      ],
      {
        entries: [entry('main'), { name: otherName, path: 'other.ashfox' }],
        modules: [dmod('util')],
      },
    );
  const graphWs = makeGraphWs('util', 'other');
  const resolved = resolveEntry(graphWs);
  assert.ok(resolved.ok);
  assert.deepEqual(
    resolved.value.nodes.map((n) => n.name),
    ['./util', 'main'],
  );
  assert.equal(resolved.value.edges[0]?.from, endpoint('main'));
  assert.equal(resolved.value.edges[0]?.to, endpoint('util'));
  assert.equal(resolved.value.compilerFingerprint, ASHFOX_WORKSPACE_COMPILER_FINGERPRINT);
  assert.notEqual(resolved.value.closureHash, resolved.value.buildKey);

  const unRes = resolveEntry(makeGraphWs('util', 'other_changed'));
  const depRes = resolveEntry(makeGraphWs('util_changed', 'other'));
  assert.ok(unRes.ok && depRes.ok);
  assert.equal(unRes.value.closureHash, resolved.value.closureHash);
  assert.notEqual(depRes.value.closureHash, resolved.value.closureHash);

  expectFail(
    resolveEntry(graphWs, { limits: { maxFiles: 0 } }),
    'workspace.budget.invalid',
    'maxFiles',
    true,
  );

  const abMods = { modules: [dmod('a'), dmod('b')] };
  const cycle = workspaceFixture(
    [
      df('main', assetSource('main', ['./a.ashfox'])),
      df('a', moduleSource('a', ['./b.ashfox'])),
      df('b', moduleSource('b', ['./a.ashfox'])),
    ],
    abMods,
  );
  const cycleRes = resolveEntry(cycle);
  expectFail(cycleRes, 'workspace.import.cycle', 'cycle', true);
  const [declaredCycle] = validateWorkspaceEntries(cycle);
  const moduleCycle = ['a', 'b', 'a'].map(endpoint);
  assert.deepEqual(declaredCycle?.importChain, moduleCycle);
  if (!cycleRes.ok) {
    assert.deepEqual(cycleRes.diagnostics[0]?.importChain, [endpoint('main'), ...moduleCycle]);
    assert.deepEqual(declaredCycle?.source, cycleRes.diagnostics[0]?.source);
    assert.deepEqual(declaredCycle?.source?.start, { offset: 27, line: 2, column: 19 });
  }

  const deepWs = workspaceFixture(
    [
      df('main', assetSource('main', ['./a.ashfox'])),
      df('a', moduleSource('a', ['./b.ashfox'])),
      df('b', moduleSource('b')),
    ],
    abMods,
  );
  for (const [imports, code, offset] of [
    [['./b.ashfox', './b.ashfox'], 'workspace.import.duplicate_alias', 62],
    [['./missing.ashfox'], 'workspace.import.relative_missing', 27],
  ] as const) {
    const invalid = workspaceFixture(
      deepWs.files.map((f) =>
        f.path === 'dragon/a.ashfox' ? { ...f, source: moduleSource('a', imports) } : f,
      ),
      abMods,
    );
    const res = resolveEntry(invalid);
    expectFail(res, code, code);
    if (!res.ok) {
      assert.deepEqual(validateWorkspaceEntries(invalid), res.diagnostics);
      assert.equal(res.diagnostics[0]?.source?.start.offset, offset);
    }
  }

  const depthRes = resolveEntry(deepWs, { limits: { maxImportDepth: 1 } });
  expectFail(depthRes, 'workspace.budget.import_depth', 'maxImportDepth', true);
  if (!depthRes.ok) {
    assert.deepEqual(depthRes.diagnostics[0]?.importChain, ['main', 'a', 'b'].map(endpoint));
    assert.deepEqual(
      validateWorkspaceEntries(deepWs, { limits: { maxImportDepth: 1 } }),
      depthRes.diagnostics,
    );
  }
  assert.deepEqual(validateWorkspaceEntries(deepWs, { limits: { maxImportDepth: 2 } }), []);
  assert.ok(resolveEntry(deepWs, { limits: { maxImportDepth: 2 } }).ok);
}

// 4. Compilation closure, package qualification, isolation, snapshot sharing, and ownership gates.
{
  const local = workspaceFixture(
    [
      df(
        'main',
        'ashfox 1\nmodel main { import "./util.ashfox" as first; import "./util.ashfox" as second; }',
      ),
      df('util', moduleSource('util')),
      df('unused', moduleSource('unused')),
    ],
    { modules: [dmod('util'), dmod('unused')] },
  );
  const localRes = resolveComp(local);
  assert.ok(localRes.ok);
  const c = localRes.value.closure;
  assert.equal(c.root.identity.packageName, 'dragon');
  assert.equal(c.root.identity.path, 'dragon/main.ashfox');
  assert.equal(c.root.identity.unitName, 'main');
  assert.equal(c.root.unit.kind, 'asset');
  assert.deepEqual(
    c.files.map((f) => f.identity.path),
    ['dragon/util.ashfox', 'dragon/main.ashfox'],
  );
  assert.equal(c.files[0]?.unit.kind, 'module');
  assert.equal(c.files[0]?.exportedNames.length, 0);
  assert.equal(c.imports.length, 2);
  assert.notEqual(c.imports[0]?.alias, c.imports[1]?.alias);
  assert.equal(c.imports[0]?.target.key, c.imports[1]?.target.key);
  assert.ok(c.imports[0]?.key.startsWith(`${c.imports[0]?.importer.key}\u0000`));
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.files) && Object.isFrozen(c.imports));

  for (const variant of [
    workspaceFixture(
      [local.files[0]!, local.files[1]!, df('unused', `${moduleSource('unused')}\n// x`)],
      {
        modules: [dmod('util'), dmod('unused')],
      },
    ),
    workspaceFixture([...local.files, df('new', moduleSource('new'))], {
      modules: [dmod('util'), dmod('unused'), dmod('new')],
    }),
    local,
  ]) {
    const r = resolveComp(variant);
    assert.ok(r.ok);
    assert.deepEqual(
      r.value.closure.files.map((f) => f.identity.key),
      c.files.map((f) => f.identity.key),
    );
    assert.equal(r.value.closure.build.closureHash, c.build.closureHash);
  }

  expectFail(
    resolveComp(local, 'main', { limits: { maxImportEdges: 1 } }),
    'workspace.budget.import_edges',
    'edges',
    true,
  );

  const dupRes = resolveComp(
    workspaceFixture(
      [
        df(
          'main',
          'ashfox 1\nmodel main { import "./util.ashfox" as same; import "./util.ashfox" as same; }',
        ),
        df('util', moduleSource('util')),
      ],
      { modules: [dmod('util')] },
    ),
  );
  expectFail(dupRes, 'workspace.import.duplicate_alias', 'root duplicate alias');
  if (!dupRes.ok) assert.equal(dupRes.diagnostics[0]?.source?.start.offset, 61);
  assert.equal(resolveComp(workspaceFixture([df('main', assetSource('not_main'))])).ok, false);

  const multiPkg = (unusedSrc: string): AuthoredAssetWorkspace =>
    packagesFixture([
      {
        name: 'app',
        root: 'app',
        entries: [entry('main')],
        modules: [],
        dependencies: ['lib', 'other'],
        files: [
          { path: 'app/main.ashfox', source: assetSource('main', ['lib/common', 'other/common']) },
        ],
      },
      {
        name: 'lib',
        root: 'lib',
        entries: [],
        modules: [
          { subpath: './common', path: 'common.ashfox' },
          { subpath: './unused', path: 'unused.ashfox' },
        ],
        files: [
          { path: 'lib/common.ashfox', source: moduleSource('common') },
          { path: 'lib/unused.ashfox', source: unusedSrc },
        ],
      },
      {
        name: 'other',
        root: 'other',
        entries: [],
        modules: [{ subpath: './common', path: 'common.ashfox' }],
        files: [{ path: 'other/common.ashfox', source: moduleSource('common') }],
      },
    ]);
  const pkgBefore = resolveWorkspaceEntryCompilation(
    multiPkg(moduleSource('unused')),
    sel('main', 'app'),
  );
  const pkgAfter = resolveWorkspaceEntryCompilation(
    multiPkg(`${moduleSource('unused')}\n// x`),
    sel('main', 'app'),
  );
  assert.ok(pkgBefore.ok && pkgAfter.ok);
  const libFile = pkgBefore.value.closure.files.find((f) => f.identity.packageName === 'lib')!;
  const otherFile = pkgBefore.value.closure.files.find((f) => f.identity.packageName === 'other')!;
  assert.ok(libFile.identity.packageInstanceKey.length > 0);
  assert.notEqual(libFile.identity.key, otherFile.identity.key);
  assert.notEqual(libFile.identity.packageInstanceKey, otherFile.identity.packageInstanceKey);
  assert.equal(pkgAfter.value.build.closureHash, pkgBefore.value.build.closureHash);
  assert.equal(
    pkgAfter.value.closure.files.find((f) => f.identity.packageName === 'lib')?.identity.key,
    libFile.identity.key,
  );

  const sameRoot = packagesFixture([
    {
      name: 'first',
      root: 'shared',
      entries: [entry('first')],
      modules: [],
      files: [{ path: 'shared/first.ashfox', source: assetSource('first') }],
    },
    {
      name: 'second',
      root: 'shared',
      entries: [entry('second')],
      modules: [],
      files: [{ path: 'shared/second.ashfox', source: assetSource('second') }],
    },
  ]);
  expectFail(prepareCompilationSnapshot(sameRoot), 'workspace.package.overlap', 'sameRoot overlap');

  const sharedFile = { path: 'deps/library/main.ashfox', source: assetSource('main') };
  const aliased = packagesFixture([
    {
      name: 'root',
      root: '',
      entries: [{ name: 'main', path: 'deps/library/main.ashfox' }],
      modules: [],
      files: [sharedFile],
    },
    {
      name: 'library',
      root: 'deps/library',
      entries: [entry('main')],
      modules: [],
      files: [sharedFile],
    },
  ]);
  assert.equal(
    prepareCompilationSnapshot({ ...aliased, files: Object.freeze([sharedFile]) }).ok,
    false,
  );

  const malformed = 'ashfox 1\nmodel broken {';
  const isoFixture = (unused = malformed) =>
    workspaceFixture(
      [df('main', 'ashfox 1\nmodel main {}'), df('other', malformed), df('unused', unused)],
      {
        entries: [entry('main'), entry('other')],
        modules: [dmod('unused')],
      },
    );
  const isoMain = resolveComp(isoFixture());
  const isoMain2 = resolveComp(isoFixture(`${malformed}\n// comment`));
  assert.ok(isoMain.ok && isoMain2.ok);
  assert.deepEqual(
    isoMain.value.closure.files.map((f) => f.identity.path),
    ['dragon/main.ashfox'],
  );
  assert.equal(isoMain2.value.build.buildKey, isoMain.value.build.buildKey);
  const isoBad = resolveComp(isoFixture(), 'other');
  assert.ok(
    !isoBad.ok &&
      isoBad.diagnostics.length === 1 &&
      isoBad.diagnostics[0]?.source?.path === 'dragon/other.ashfox',
  );
  const wholeDiags = validateWorkspaceEntries(isoFixture());
  assert.ok(wholeDiags.some((d) => d.source?.path === 'dragon/other.ashfox'));
  assert.equal(wholeDiags.filter((d) => d.source?.path === 'dragon/unused.ashfox').length, 1);

  const snapWs = workspaceFixture(
    [
      df('main', 'ashfox 1\nmodel main { import "./util.ashfox" as util; }'),
      df('other', 'ashfox 1\nmodel other { import "./util.ashfox" as util; }'),
      df('util', moduleSource('util')),
    ],
    { entries: [entry('main'), entry('other')], modules: [dmod('util')] },
  );
  const snap1 = prepareCompilationSnapshot(snapWs, {});
  const snap2 = prepareCompilationSnapshot(snapWs, {});
  assert.ok(snap1.ok && snap2.ok);
  const entriesRes = resolveCompilationEntries(snap1.value);
  assert.ok(entriesRes.ok && entriesRes.value.length === 2);
  const m1 = resolveWorkspaceEntryCompilationFromSnapshot(snap1.value, sel('main'));
  const o1 = resolveWorkspaceEntryCompilationFromSnapshot(snap1.value, sel('other'));
  const m2 = resolveWorkspaceEntryCompilationFromSnapshot(snap2.value, sel('main'));
  assert.ok(m1.ok && o1.ok && m2.ok);
  assert.equal(
    o1.value.closure.files.find((f) => f.identity.path === 'dragon/util.ashfox')!.unit,
    m1.value.closure.files.find((f) => f.identity.path === 'dragon/util.ashfox')!.unit,
  );
  assert.notEqual(m2.value.closure.root.unit, m1.value.closure.root.unit);
  assert.deepEqual(m2.value.build, m1.value.build);
  assert.equal(prepareCompilationSnapshot(snapWs, { limits: { maxFiles: 1 } }).ok, false);
}

// 5. Typed settings and directory workspace diagnostics for malformed values.
{
  let conversions = 0;
  const hostile = {
    toString() {
      conversions += 1;
      throw new Error('toString must not run');
    },
    valueOf() {
      conversions += 1;
      throw new Error('valueOf must not run');
    },
    [Symbol.toPrimitive]() {
      conversions += 1;
      throw new Error('toPrimitive must not run');
    },
  };
  const malformedLeaves: readonly unknown[] = [{ toString: 0 }, Object.create(null), hostile];
  for (const leaf of malformedLeaves) {
    const layer = { blocks: { tilePx: leaf } };
    for (const run of [() => validateSettingsLayer(layer), () => resolveSettings(layer as never)]) {
      assert.throws(run, (error: unknown) => {
        assert.ok(error instanceof SettingsInputError);
        assert.equal(error.code, 'settings.invalid');
        assert.equal(error.pointer, '/blocks/tilePx');
        assert.equal(error.actual, leaf);
        assert.match(error.message, /\/blocks\/tilePx/);
        return true;
      });
    }
  }
  assert.equal(conversions, 0);

  assert.throws(
    () => validateSettingsLayer({ blocks: { tilePx: 48 } }),
    (error: unknown) => {
      assert.ok(error instanceof SettingsInputError);
      assert.equal(error.actual, 48);
      assert.match(error.message, /\/blocks\/tilePx.*received 48/);
      return true;
    },
  );

  const validOverrides = {
    blocks: { tilePx: 32 as const, noiseStrength: 0 },
    water: { flowSpeed: 0 },
  };
  assert.equal(validateSettingsLayer(validOverrides).blocks?.tilePx, 32);
  const resolvedSettings = resolveSettings(validOverrides);
  assert.equal(resolvedSettings.blocks.tilePx, 32);
  assert.equal(resolvedSettings.blocks.noiseStrength, 0);
  assert.equal(resolvedSettings.water.flowSpeed, 0);

  const showcaseConfig = JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, '../../../../../docs/showcase/.ashfoxworkspace'),
      'utf8',
    ),
  ) as Record<string, unknown>;
  const validWorkspace = readDirectoryWorkspace(
    JSON.stringify({ ...showcaseConfig, settings: validOverrides }),
  );
  assert.equal(validWorkspace.settings?.blocks?.tilePx, 32);
  assert.equal(validWorkspace.settings?.blocks?.noiseStrength, 0);
  assert.equal(validWorkspace.settings?.water?.flowSpeed, 0);

  for (const [patch, pointer] of [
    [{ settings: { blocks: { tilePx: {} } } }, '/settings/blocks/tilePx'],
    [{ settings: { blocks: { tilePx: { toString: 0 } } } }, '/settings/blocks/tilePx'],
    [{ name: { toString: 0 } }, '/name'],
  ] as const) {
    assert.throws(
      () => readDirectoryWorkspace(JSON.stringify({ ...showcaseConfig, ...patch })),
      (error: unknown) => {
        assert.ok(error instanceof SpriteInputError);
        assert.equal(error.diagnostics[0]?.code, 'workspace.config');
        assert.ok(error.diagnostics[0]?.message.includes(pointer));
        return true;
      },
    );
  }
}

console.log(
  'workspace contract, budget, graph, closure, isolation, snapshot and redteam checks ok',
);
