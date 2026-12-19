import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ASHFOX_PACKAGE_FORMAT,
  ASHFOX_PACKAGE_VERSION,
  DEFAULT_WORKSPACE_LIMITS,
  resolveWorkspaceEntry,
  type WorkspaceFile,
} from '../../../src/project/workspace';
import { compileAssetWorkspaceEntry, openAssetProject } from '../../../src';
import { readDirectoryWorkspace } from '../../../src/project/directory/read';
import { SpriteInputError } from '../../../src/project/sprite/contract';
import { SettingsInputError, resolveSettings, validateSettingsLayer } from '../../../src/settings';
import { inputDiagnostic, workspacePackages } from '../../../src/project/workspace/contract';
import type { WorkspaceReadResult } from '../../../src/project/workspace/diagnostic';
import {
  prepareCompilationSnapshot,
  resolveWorkspaceEntryCompilation,
} from '../../../src/project/workspace/graph';
import {
  withWorkspaceLimits,
  type WorkspaceLimitsOverride,
} from '../../../src/project/workspace/limits';
import { normalizeLogicalPath } from '../../../src/project/workspace/path';
import { validAssetWorkspace } from '../../program/asset/fixture';
import { assetSource, moduleSource, packagesFixture, workspaceFixture } from './fixtures';

const expectFail = <T>(result: WorkspaceReadResult<T>, code: string, label: string): void => {
  assert.equal(result.ok, false, `${label}: expected rejection`);
  if (!result.ok) assert.equal(result.diagnostics[0]?.code, code, `${label}: unexpected code`);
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
const df = (name: string, source: string): WorkspaceFile => ({
  path: `dragon/${name}.ashfox`,
  source,
});
const dmod = (name: string) => ({ subpath: `./${name}`, path: `${name}.ashfox` });
const sel = (entryName = 'main', packageName = 'dragon') => ({ packageName, entryName });

// 1. Path traversal, closed-contract, limits, and pre-read budget guards.
{
  const source = assetSource('main');
  const ws = workspaceFixture([df('main', source)]);
  const opened = prepareCompilationSnapshot(ws);
  assert.ok(opened.ok && Object.isFrozen(opened.value));

  for (const invalid of [
    { ...ws, manifest: { ...ws.manifest, extra: true } },
    { ...ws, lock: {} },
    { ...ws, files: [df('main', 'bad\uD800')] },
    { ...ws, files: [df('main', source), { path: 'dragon/MAIN.ashfox', source }] },
  ]) {
    assert.equal(prepareCompilationSnapshot(invalid).ok, false);
  }
  for (const badPath of [
    '../escape.ashfox',
    '/absolute.ashfox',
    'a//b.ashfox',
    'a/../b.ashfox',
    'a\\b.ashfox',
    'a%2Fb.ashfox',
    'e\u0301.ashfox',
    'bad\uD800.ashfox',
  ]) {
    assert.throws(() => normalizeLogicalPath(badPath), badPath);
  }
  for (const limits of [
    { maxSourceBytes: source.length - 1 },
    { maxSourceCodeUnits: source.length - 1 },
    { maxPathCodeUnits: 5 },
  ]) {
    assert.equal(prepareCompilationSnapshot(ws, { limits }).ok, false);
  }
  for (const bad of [{ maxFiles: Number.NaN }, { maxFiles: 0 }, { maxDependencies: 0 }]) {
    assert.throws(() => withWorkspaceLimits(bad));
  }
  expectFail(
    prepareCompilationSnapshot({}, { limits: { maxPackages: 0 } }),
    'workspace.budget.invalid',
    'invalid limits',
  );

  for (const [label, build, limits, code, size] of [
    ['packages', (l: unknown[]) => l, { maxPackages: 2 }, 'workspace.budget.packages', 3],
    [
      'entries',
      (l: unknown[]) => [wsPkg('a', pkgManifest(l))],
      { maxEntries: 3 },
      'workspace.budget.entries',
      4,
    ],
    [
      'modules',
      (l: unknown[]) => [wsPkg('a', pkgManifest([], l))],
      { maxModules: 2 },
      'workspace.budget.modules',
      3,
    ],
    [
      'deps',
      (l: unknown[]) => [wsPkg('a', pkgManifest([], [], l))],
      { maxDependencies: 2 },
      'workspace.budget.dependencies',
      3,
    ],
  ] as const) {
    const trapped = trappedArray(size);
    expectFail(checkPackages(build(trapped.list), limits), code, label);
    assert.equal(trapped.reads(), 0, `${label}: zero reads`);
  }
  assert.equal(DEFAULT_WORKSPACE_LIMITS.maxDependencies, 64);

  const unreadable = new Proxy([], {
    get(target, key, receiver) {
      if (key === 'length') throw new Error('Array length unavailable');
      return Reflect.get(target, key, receiver);
    },
  });
  expectFail(checkPackages(unreadable), 'workspace.contract.array', 'unreadable packages');
}

// 2. Graph cycles, import depth/edges, package root overlap, and openAssetProject fail-closed.
{
  const abMods = { modules: [dmod('a'), dmod('b')] };
  const cycle = workspaceFixture(
    [
      df('main', assetSource('main', ['./a.ashfox'])),
      df('a', moduleSource('a', ['./b.ashfox'])),
      df('b', moduleSource('b', ['./a.ashfox'])),
    ],
    abMods,
  );
  expectFail(resolveWorkspaceEntry(cycle, sel()), 'workspace.import.cycle', 'cycle');

  const deep = workspaceFixture(
    [
      df('main', assetSource('main', ['./a.ashfox'])),
      df('a', moduleSource('a', ['./b.ashfox'])),
      df('b', moduleSource('b')),
    ],
    abMods,
  );
  expectFail(
    resolveWorkspaceEntry(deep, sel(), { limits: { maxImportDepth: 1 } }),
    'workspace.budget.import_depth',
    'maxImportDepth',
  );
  expectFail(
    resolveWorkspaceEntryCompilation(deep, sel(), { limits: { maxImportEdges: 1 } }),
    'workspace.budget.import_edges',
    'maxImportEdges',
  );

  const sameRoot = packagesFixture([
    {
      name: 'first',
      root: 'shared',
      entries: [{ name: 'first', path: 'first.ashfox' }],
      modules: [],
      files: [{ path: 'shared/first.ashfox', source: assetSource('first') }],
    },
    {
      name: 'second',
      root: 'shared',
      entries: [{ name: 'second', path: 'second.ashfox' }],
      modules: [],
      files: [{ path: 'shared/second.ashfox', source: assetSource('second') }],
    },
  ]);
  expectFail(prepareCompilationSnapshot(sameRoot), 'workspace.package.overlap', 'overlap');

  const wolfWs = validAssetWorkspace();
  const wolfEntry = { packageName: 'wolf', entryName: 'wolf' };
  const id = { id: 'project:cmd', revision: 'rev:1', createdAt: '2026-01-01T08:09:10.123Z' };
  const opened = openAssetProject({ workspace: wolfWs, entry: wolfEntry, identity: id });
  assert.ok(opened.ok && Object.isFrozen(opened.project.document));
  assert.ok(compileAssetWorkspaceEntry(wolfWs, wolfEntry).ok);
  for (const badId of [
    { ...id, extra: true },
    { ...id, revision: '' },
    { ...id, createdAt: '2026-01-01T08:09:10Z' },
  ]) {
    const fail = openAssetProject({ workspace: wolfWs, entry: wolfEntry, identity: badId });
    assert.ok(!fail.ok && fail.diagnostics[0]?.code === 'asset-project.invalid-identity');
  }
  const badWs = openAssetProject({
    workspace: validAssetWorkspace('ashfox 1\nmodel wolf {'),
    entry: wolfEntry,
    identity: id,
  });
  assert.ok(!badWs.ok);
}

// 3. Hostile settings and directory workspace diagnostics.
{
  let conversions = 0;
  const hostile = {
    toString() {
      conversions += 1;
      throw new Error('toString must not run');
    },
    [Symbol.toPrimitive]() {
      conversions += 1;
      throw new Error('toPrimitive must not run');
    },
  };
  for (const leaf of [{ toString: 0 }, Object.create(null), hostile]) {
    assert.throws(
      () => validateSettingsLayer({ blocks: { tilePx: leaf } }),
      (error: unknown) => error instanceof SettingsInputError && error.pointer === '/blocks/tilePx',
    );
  }
  assert.equal(conversions, 0);
  assert.equal(resolveSettings({ blocks: { tilePx: 32 } }).blocks.tilePx, 32);

  const showcaseConfig = JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, '../../../../../docs/showcase/.ashfoxworkspace'),
      'utf8',
    ),
  ) as Record<string, unknown>;
  assert.throws(
    () =>
      readDirectoryWorkspace(
        JSON.stringify({ ...showcaseConfig, settings: { blocks: { tilePx: {} } } }),
      ),
    (error: unknown) =>
      error instanceof SpriteInputError && error.diagnostics[0]?.code === 'workspace.config',
  );
}

// 4. Invalid combat axes and crowd_fps are diagnosed before lowering defaults.
{
  const wolfEntry = { packageName: 'wolf', entryName: 'wolf' };
  const compileWolf = (settings: string, motion?: string) => {
    const source = validAssetWorkspace().files[0]!.source.replace(
      'settings { density = 16; forward = north; }',
      `settings { density = 16; forward = north;${settings ? ` ${settings}` : ''} }${
        motion
          ? `\n  motion strike : CreatureRig {\n    duration = 0.5s; fps = 20; loop = once;\n    ${motion}\n  }\n  motions = [strike];`
          : ''
      }`,
    );
    return { source, result: compileAssetWorkspaceEntry(validAssetWorkspace(source), wolfEntry) };
  };
  const sliceAt = (source: string, range: { start: { offset: number }; end: { offset: number } }) =>
    source.slice(range.start.offset, range.end.offset);
  const expectValueDiag = (
    settings: string,
    motion: string | undefined,
    expectedValue: string,
    label: string,
  ) => {
    const { source, result } = compileWolf(settings, motion);
    assert.equal(result.ok, false, `${label}: expected compile failure`);
    if (!result.ok) {
      assert.ok(
        result.diagnostics.some(
          (d) => d.source !== undefined && sliceAt(source, d.source) === expectedValue,
        ),
        `${label}: expected diagnostic spanning "${expectedValue}", got ${JSON.stringify(
          result.diagnostics.map((d) => ({
            code: d.code,
            message: d.message,
            span: d.source ? sliceAt(source, d.source) : null,
          })),
        )}`,
      );
    }
  };
  const combatOp = (kind: 'squash' | 'smear', axis?: string) =>
    `${kind} root { ${kind === 'smear' ? 'range = 0.1s..0.3s;' : 'at = 0.2s;'} ${
      axis === undefined ? '' : `axis = ${axis};`
    } }`;

  for (const kind of ['squash', 'smear'] as const) {
    for (const bad of ['diagonal', '99']) {
      expectValueDiag('', combatOp(kind, bad), bad, `${kind} axis=${bad}`);
    }
    const omitted = compileWolf('', combatOp(kind)).result;
    assert.equal(omitted.ok, true, `${kind} omitted axis`);
    for (const axis of ['x', 'y', 'z'] as const) {
      const valid = compileWolf('', combatOp(kind, axis)).result;
      assert.equal(valid.ok, true, `${kind} axis=${axis}`);
      if (omitted.ok && valid.ok) {
        if (axis === 'y')
          assert.deepEqual(
            valid.model.animations,
            omitted.model.animations,
            `${kind} omitted axis matches axis=y`,
          );
        else
          assert.notDeepEqual(
            valid.model.animations,
            omitted.model.animations,
            `${kind} axis=${axis} differs from default y`,
          );
      }
    }
  }

  for (const crowd of ['', 'crowd = false;', 'crowd = true;'] as const) {
    const crowdLabel = crowd || 'crowd omitted';
    const crowdOn = crowd === 'crowd = true;';
    for (const bad of ['0', '121', '15.5', 'fast', 'true']) {
      expectValueDiag(
        `${crowd} crowd_fps = ${bad};`,
        undefined,
        bad,
        `${crowdLabel} crowd_fps=${bad}`,
      );
    }
    for (const fps of [undefined, '1', '120'] as const) {
      const settings = `${crowd}${fps === undefined ? '' : ` crowd_fps = ${fps};`}`;
      const compiled = compileWolf(settings).result;
      assert.equal(compiled.ok, true, `${crowdLabel} crowd_fps=${fps ?? 'omitted'}`);
      if (compiled.ok) {
        if (crowdOn) {
          assert.equal(compiled.model.crowd, true, `${crowdLabel} crowd_fps=${fps ?? 'omitted'}`);
          assert.equal(
            compiled.model.crowdFps,
            fps === undefined ? 30 : Number(fps),
            `${crowdLabel} crowd_fps=${fps ?? 'omitted'}`,
          );
        } else {
          assert.equal(
            compiled.model.crowd,
            undefined,
            `${crowdLabel} stays disabled (${fps ?? 'omitted'})`,
          );
          assert.equal(
            compiled.model.crowdFps,
            undefined,
            `${crowdLabel} omits crowdFps (${fps ?? 'omitted'})`,
          );
        }
      }
    }
  }
}

console.log('workspace contract, budget, graph, openAssetProject and settings checks ok');
