import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { readSnapshot } from '@ashfox/asset-build';
import { planWorkspaceExecution } from '../../../../packages/asset-build/src/node/entryPlan';
import {
  collectLocalStdOverrides,
  resolveStdLibraryFiles,
} from '../../../../packages/asset-build/src/node/stdlib';
import type { DiskCacheContext } from '../../../../packages/asset-build/src/node/diskCache';
import { INDEX_SOURCE } from '../../../../packages/engine-core/tests/support/defaults';
import { modelDefaults } from '../../../../packages/engine-core/src/project/stdlib/defaults';
import {
  implicitStdModules,
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
} from '../../../../packages/engine-core/src/project/stdlib/resolve';

const ENTRY = 'assets/models/probe.ashfox';
const A = 'library/std/probe/a.ashfox';
const B = 'library/std/probe/b.ashfox';
const Z = 'library/std/probe/z.ashfox';
const UNUSED = 'library/std/unused/other.ashfox';

const aSource = 'ashfox 1\nmodule a { export design Tone { dark: color = #123456; } }\n';
const zSource = `ashfox 1
module z {
  import "std/probe/a" as a;
  export design Tone { dark: color = a.Tone.dark; }
}
`;
const bSource = 'ashfox 1\nmodule b { export design Tone { light: color = #778899; } }\n';

const entrySource = `ashfox 1
model probe {
  import "std/probe/z" as z;
  import "std/probe/b" as b;
  settings { density = 16; forward = north; profile = prop; }
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  resource SC : surface_contract { chart part { layout = box; coverage = opaque; } material = opaque; }
  surface skin: SC { material = opaque; texture atlas {
    density = 2; background = void; background_alpha = 255;
    palette { void = #282828; tone = (z.Tone.dark, #435466, b.Tone.light); }
    chart part { layout = box; fill = tone; }
  } }
  component C { requires rig s: R; requires surface u: SC; bind bone root to s.root;
    geometry { bone root { cube part { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.part; } } }
  }
  use main : C { s = R; u = skin; }
}
`;

// The isolated bundled and disk libraries must contain the canonical implicit
// dependencies of the probe, using the same authored std sources.
const implicitFiles = [...implicitStdModules('model'), ...modelDefaults(INDEX_SOURCE)]
  .sort()
  .map((specifier) => {
    const logicalPath = virtualLibraryLogicalPath(specifier);
    return {
      path: logicalPath,
      source: fs.readFileSync(path.resolve(__dirname, '../../../../packages', logicalPath), 'utf8'),
    };
  });
const implicitPaths = implicitFiles.map((file) => file.path);
const bundled = {
  ...Object.fromEntries(
    implicitFiles.map((file) => [virtualLibrarySpecifierFromPath(file.path)!, file.source]),
  ),
  'std/probe/a': aSource.replace('#123456', '#654321'),
  'std/probe/z': zSource
    .replace('a.Tone.dark', '#999999')
    .replace('  import "std/probe/a" as a;\n', ''),
  'std/probe/b': bSource,
};

const writeSource = (root: string, relative: string, source: string): void => {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
};

const writeWorkspace = (
  root: string,
  include: readonly string[],
  ignore: readonly string[] = [],
): string => {
  const input = path.join(root, '.ashfoxworkspace');
  writeSource(root, ENTRY, entrySource);
  // Reverse creation order and CRLF inputs exercise ordering and normalization.
  writeSource(root, Z, zSource.replaceAll('\n', '\r\n'));
  writeSource(root, A, aSource.replaceAll('\n', '\r\n'));
  writeSource(root, UNUSED, 'ashfox 1\nmodule other {}\n');
  fs.writeFileSync(
    input,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'std_probe',
      packages: [
        {
          name: 'app',
          root: 'assets/models',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'probe', path: 'probe.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include,
      ignore,
      build: { directory: 'dist/build' },
      exports: [],
    }),
  );
  return input;
};

const traceStdIO = (root: string) => {
  const base = path.join(root, 'library/std');
  const readdir = mock.method(fs, 'readdirSync');
  const open = mock.method(fs, 'openSync');
  const relative = (value: unknown): string[] =>
    typeof value === 'string' && (value === base || value.startsWith(base + path.sep))
      ? [path.relative(root, value).split(path.sep).join('/')]
      : [];
  const reset = (): void => {
    readdir.mock.resetCalls();
    open.mock.resetCalls();
  };
  return {
    reset,
    assertCalls: (directories: readonly string[], files: readonly string[]): void => {
      assert.deepEqual(
        readdir.mock.calls.flatMap((call) => relative(call.arguments[0])).sort(),
        directories,
      );
      assert.deepEqual(
        open.mock.calls.flatMap((call) => relative(call.arguments[0])).sort(),
        files,
      );
      reset();
    },
    restore: (): void => {
      open.mock.restore();
      readdir.mock.restore();
    },
  };
};

const expectedFiles = [
  { path: ENTRY, source: entrySource },
  { path: A, source: aSource },
  { path: B, source: bSource },
  { path: Z, source: zSource },
  ...implicitFiles,
];
const directories = ['library/std', 'library/std/probe', 'library/std/unused'];
const opened = [A, Z, UNUSED].sort();
const diskDirectories = [
  ...new Set([
    ...directories,
    ...implicitPaths.flatMap((file) => {
      const parts = file.split('/');
      return parts.slice(2, -1).map((_, i) => parts.slice(0, i + 3).join('/'));
    }),
  ]),
].sort();
const diskOpened = [...opened, ...implicitPaths].sort();

const verifyReadAndPlan = (
  root: string,
  include: readonly string[],
  ignore: readonly string[],
  order: readonly string[],
): void => {
  const input = writeWorkspace(root, include, ignore);
  const expected = order.map((file) => expectedFiles.find((candidate) => candidate.path === file)!);
  const cache: DiskCacheContext = {
    enabled: true,
    directory: path.join(root, '.ashfox-cache'),
    fingerprint: 'std-probe',
  };
  const trace = traceStdIO(root);
  try {
    const snapshot = readSnapshot(input);
    trace.assertCalls(directories, opened);
    assert.deepEqual(snapshot.files, expected);
    assert.deepEqual(readSnapshot(input), snapshot, 'warm snapshot is byte-identical');
    trace.assertCalls(directories, opened);

    const cold = planWorkspaceExecution(snapshot, cache);
    assert.deepEqual(cold.files, expected);
    assert.equal(cold.files, snapshot.files);
    trace.assertCalls([], []);
    assert.deepEqual(planWorkspaceExecution(snapshot, cache), cold);
    trace.assertCalls([], []);

    // Change a local override after sealing. Planning the previous snapshot must
    // neither observe its new source nor replace it with the bundled version.
    writeSource(root, A, aSource.replace('#123456', '#abcdef'));
    fs.unlinkSync(path.join(root, Z));
    trace.reset();
    assert.deepEqual(planWorkspaceExecution(snapshot, cache), cold);
    trace.assertCalls([], []);
    const fresh = readSnapshot(input);
    trace.assertCalls(directories, [A, UNUSED].sort());
    assert.notEqual(fresh.hash, snapshot.hash);
    assert.equal(fresh.files.find((file) => file.path === Z)?.source, bundled['std/probe/z']);
    assert.notEqual(planWorkspaceExecution(fresh, cache).sourceHash, cold.sourceHash);
    trace.assertCalls([], []);
  } finally {
    trace.restore();
  }
};

const verifySingleMapPrecedence = (root: string): void => {
  writeWorkspace(root, ['assets/**/*.ashfox']);
  const trace = traceStdIO(root);
  try {
    const local = collectLocalStdOverrides(root);
    trace.assertCalls(directories, opened);
    writeSource(root, Z, bundled['std/probe/z']);
    trace.reset();
    const base = new Map(Object.entries(bundled));
    const existing = [
      { path: ENTRY, source: entrySource },
      { path: Z, source: bundled['std/probe/z'] },
    ];
    assert.deepEqual(resolveStdLibraryFiles(existing, base, local), [
      expectedFiles[0],
      expectedFiles[3],
      ...implicitFiles,
      expectedFiles[1],
      expectedFiles[2],
    ]);
    trace.assertCalls([], []);
  } finally {
    trace.restore();
  }
};

const verifyNoOverrides = (root: string): void => {
  const input = writeWorkspace(root, ['assets/**/*.ashfox']);
  const stdDir = path.join(root, 'library/std');
  fs.rmSync(stdDir, { recursive: true });
  const trace = traceStdIO(root);
  try {
    const absent = readSnapshot(input);
    trace.assertCalls([], []);
    assert.deepEqual(absent.files, [
      expectedFiles[0],
      ...implicitFiles,
      expectedFiles[2],
      { path: Z, source: bundled['std/probe/z'] },
    ]);
    fs.mkdirSync(stdDir);
    assert.deepEqual(readSnapshot(input), absent);
    trace.assertCalls(['library/std'], []);
    const cache: DiskCacheContext = {
      enabled: false,
      directory: path.join(root, '.ashfox-cache'),
      fingerprint: 'std-probe',
    };
    assert.deepEqual(planWorkspaceExecution(absent, cache).files, absent.files);
    trace.assertCalls([], []);
  } finally {
    trace.restore();
  }
};

const verifyFailureBoundary = (root: string): void => {
  const input = writeWorkspace(root, ['assets/**/*.ashfox']);
  const cache: DiskCacheContext = {
    enabled: false,
    directory: path.join(root, '.ashfox-cache'),
    fingerprint: 'std-probe',
  };
  const snapshot = readSnapshot(input);
  const plan = planWorkspaceExecution(snapshot, cache);
  // An invalid override added after sealing only affects a new snapshot.
  fs.symlinkSync(path.join(root, A), path.join(root, 'library/std/probe/invalid.ashfox'));
  const trace = traceStdIO(root);
  try {
    assert.deepEqual(planWorkspaceExecution(snapshot, cache), plan);
    trace.assertCalls([], []);
    assert.throws(() => readSnapshot(input), {
      code: 'source.symlink',
      message: 'library/std/probe/invalid.ashfox',
    });
  } finally {
    trace.restore();
  }
};

const verifyIncludedChange = (root: string, change: 'identity' | 'final'): void => {
  const input = writeWorkspace(root, ['assets/**/*.ashfox', Z]);
  const target = path.join(root, Z);
  const expected = fs.statSync(target);
  const originalFstat = fs.fstatSync;
  let descriptorStats = 0;
  const stat = mock.method(fs, 'fstatSync', (fd: number) => {
    const actual = originalFstat(fd);
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) return actual;
    descriptorStats++;
    // Keep pathname metadata unchanged while simulating a different opened
    // identity or a mutation between the first and final descriptor stats.
    if (change === 'identity') return Object.assign(actual, { ino: actual.ino + 1 });
    if (descriptorStats === 2) return Object.assign(actual, { mtimeMs: actual.mtimeMs + 1 });
    return actual;
  });
  const trace = traceStdIO(root);
  try {
    assert.throws(() => readSnapshot(input), { code: 'source.changed', message: target });
    trace.assertCalls(['library/std', 'library/std/probe'], [A, Z]);
    assert.equal(descriptorStats, 2);
  } finally {
    trace.restore();
    stat.mock.restore();
  }
};

const verifyDiskSnapshotChanges = (
  cold: ReturnType<typeof readSnapshot>,
  plan: ReturnType<typeof planWorkspaceExecution>,
  cache: DiskCacheContext,
  trace: ReturnType<typeof traceStdIO>,
): void => {
  const { root, input } = cold;
  // The workspace map, not a stale cached copy of the same directory, owns deletions.
  fs.unlinkSync(path.join(root, B));
  const fresh = readSnapshot(input);
  trace.assertCalls(diskDirectories, diskOpened);
  const missingFiles = cold.files.filter((file) => file.path !== B);
  assert.deepEqual(fresh.files, missingFiles);
  assert.notEqual(fresh.hash, cold.hash);
  assert.deepEqual(planWorkspaceExecution(cold, cache), plan);
  trace.assertCalls([], []);

  const missingImport = {
    code: 'source.import',
    message: `Unresolved import "std/probe/b" from "${ENTRY}"`,
  };
  const missingHash = fresh.hash;
  assert.throws(() => planWorkspaceExecution(fresh, cache), missingImport);
  trace.assertCalls([], []);

  // A later read can restore the module, but not retroactively change the
  // absence captured by the earlier snapshot.
  writeSource(root, B, bSource);
  trace.reset();
  const restored = readSnapshot(input);
  trace.assertCalls(diskDirectories, [...diskOpened, B].sort());
  assert.deepEqual(restored, cold);
  assert.deepEqual(planWorkspaceExecution(restored, cache), plan);
  assert.throws(() => planWorkspaceExecution(fresh, cache), missingImport);
  assert.equal(fresh.hash, missingHash);
  assert.deepEqual(fresh.files, missingFiles);
  trace.assertCalls([], []);
};

const verifyDiskReadAndPlan = (repo: string): void => {
  // The workspace's local std directory is also the repository's bundled library.
  const root = path.join(repo, 'packages');
  const input = writeWorkspace(root, ['assets/**/*.ashfox', Z]);
  writeSource(root, B, bSource);
  for (const file of implicitFiles) writeSource(root, file.path, file.source);
  writeSource(repo, 'package.json', '{}');
  const libraryRoot = path.join(root, 'library/std');
  const originalStat = fs.statSync;
  // In the isolated child, hide the source checkout's bundled root to exercise
  // the actual disk fallback to cwd, where the two std roots coincide.
  const stat = mock.method(fs, 'statSync', (target: fs.PathLike, options?: fs.StatOptions) => {
    if (
      typeof target === 'string' &&
      target.endsWith(path.sep + 'library' + path.sep + 'std') &&
      target !== libraryRoot
    ) {
      throw Object.assign(new Error('Not the fixture repository'), { code: 'ENOENT' });
    }
    return originalStat(target, options);
  });
  const trace = traceStdIO(root);
  const allOpened = [...diskOpened, B].sort();
  const expected = [
    expectedFiles[0],
    expectedFiles[3],
    ...implicitFiles,
    expectedFiles[1],
    expectedFiles[2],
  ];
  const cache: DiskCacheContext = {
    enabled: true,
    directory: path.join(root, '.ashfox-cache'),
    fingerprint: 'std-disk',
  };
  try {
    assert.equal(globalThis.ASHFOX_STD_LIBRARY, undefined);
    const cold = readSnapshot(input);
    trace.assertCalls(diskDirectories, allOpened);
    assert.ok(
      stat.mock.calls.some((call) => call.arguments[0] === path.join(repo, 'package.json')),
    );
    assert.deepEqual(cold.files, expected);
    assert.deepEqual(readSnapshot(input), cold);
    trace.assertCalls(diskDirectories, allOpened);
    const plan = planWorkspaceExecution(cold, cache);
    assert.deepEqual(plan.files, expected);
    trace.assertCalls([], []);
    assert.deepEqual(planWorkspaceExecution(cold, cache), plan);
    trace.assertCalls([], []);

    verifyDiskSnapshotChanges(cold, plan, cache, trace);
  } finally {
    trace.restore();
    stat.mock.restore();
  }
};

const verifyDiskInChild = (root: string): void => {
  fs.mkdirSync(root);
  const result = spawnSync(
    process.execPath,
    [
      '-r',
      path.resolve(__dirname, '../../../../scripts/tests/tsRegister.js'),
      __filename,
      '--disk-stdlib',
    ],
    { cwd: root, encoding: 'utf8', timeout: 45_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
};

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-std-overrides-')));
const original = globalThis.ASHFOX_STD_LIBRARY;
try {
  if (process.argv[2] === '--disk-stdlib') {
    verifyDiskReadAndPlan(process.cwd());
  } else {
    globalThis.ASHFOX_STD_LIBRARY = bundled;
    verifyReadAndPlan(
      path.join(temp, 'virtual'),
      ['assets/**/*.ashfox'],
      [],
      [ENTRY, ...implicitPaths, A, B, Z],
    );
    verifyReadAndPlan(
      path.join(temp, 'included'),
      ['assets/**/*.ashfox', Z],
      [],
      [ENTRY, Z, ...implicitPaths, A, B],
    );
    verifyReadAndPlan(
      path.join(temp, 'ignored'),
      ['assets/**/*.ashfox'],
      ['library/std/**'],
      [ENTRY, ...implicitPaths, A, B, Z],
    );
    verifySingleMapPrecedence(path.join(temp, 'existing'));
    verifyNoOverrides(path.join(temp, 'absent'));
    verifyFailureBoundary(path.join(temp, 'failure'));
    verifyIncludedChange(path.join(temp, 'identity'), 'identity');
    verifyIncludedChange(path.join(temp, 'final'), 'final');
    verifyDiskInChild(path.join(temp, 'disk'));
    console.log(
      'stdlib overrides: single disk walk, precedence, cold/warm plan parity and descriptor consistency pass',
    );
  }
} finally {
  globalThis.ASHFOX_STD_LIBRARY = original;
  fs.rmSync(temp, { recursive: true, force: true });
}
