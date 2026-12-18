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
    geometry { bone root { cube part { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.part; } } }
  }
  use main : C { s = R; u = skin; }
}
`;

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

const expectedFiles = [
  { path: ENTRY, source: entrySource },
  { path: A, source: aSource },
  { path: B, source: bSource },
  { path: Z, source: zSource },
  ...implicitFiles,
];

const verifyReadAndPlan = (
  root: string,
  include: readonly string[],
  order: readonly string[],
): void => {
  const input = writeWorkspace(root, include);
  const expected = order.map((file) => expectedFiles.find((c) => c.path === file)!);
  const cache: DiskCacheContext = {
    enabled: true,
    directory: path.join(root, '.ashfox-cache'),
    fingerprint: 'std-probe',
  };
  const snapshot = readSnapshot(input);
  assert.deepEqual(snapshot.files, expected);
  assert.deepEqual(readSnapshot(input), snapshot, 'warm snapshot is byte-identical');
  const cold = planWorkspaceExecution(snapshot, cache);
  assert.deepEqual(cold.files, expected);
  assert.equal(cold.files, snapshot.files);
  assert.deepEqual(planWorkspaceExecution(snapshot, cache), cold);

  // Post-seal edits do not mutate sealed snapshot; fresh read reflects them.
  writeSource(root, A, aSource.replace('#123456', '#abcdef'));
  fs.unlinkSync(path.join(root, Z));
  assert.deepEqual(planWorkspaceExecution(snapshot, cache), cold);
  const fresh = readSnapshot(input);
  assert.notEqual(fresh.hash, snapshot.hash);
  assert.equal(fresh.files.find((file) => file.path === Z)?.source, bundled['std/probe/z']);
  assert.notEqual(planWorkspaceExecution(fresh, cache).sourceHash, cold.sourceHash);
};

const verifySingleMapPrecedence = (root: string): void => {
  writeWorkspace(root, ['assets/**/*.ashfox']);
  const local = collectLocalStdOverrides(root);
  writeSource(root, Z, bundled['std/probe/z']);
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
};

const verifyNoOverrides = (root: string): void => {
  const input = writeWorkspace(root, ['assets/**/*.ashfox']);
  fs.rmSync(path.join(root, 'library/std'), { recursive: true });
  const absent = readSnapshot(input);
  assert.deepEqual(absent.files, [
    expectedFiles[0],
    ...implicitFiles,
    expectedFiles[2],
    { path: Z, source: bundled['std/probe/z'] },
  ]);
};

const verifyIncludedChange = (root: string): void => {
  const input = writeWorkspace(root, ['assets/**/*.ashfox', Z]);
  const target = path.join(root, Z);
  const expected = fs.statSync(target);
  const originalFstat = fs.fstatSync;
  let descriptorStats = 0;
  const stat = mock.method(fs, 'fstatSync', (fd: number) => {
    const actual = originalFstat(fd);
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) return actual;
    descriptorStats++;
    if (descriptorStats === 2) return Object.assign(actual, { mtimeMs: actual.mtimeMs + 1 });
    return actual;
  });
  try {
    assert.throws(() => readSnapshot(input), { code: 'source.changed', message: target });
    assert.equal(descriptorStats, 2);
  } finally {
    stat.mock.restore();
  }
};

const verifyDiskReadAndPlan = (repo: string): void => {
  const root = path.join(repo, 'packages');
  const input = writeWorkspace(root, ['assets/**/*.ashfox', Z]);
  writeSource(root, B, bSource);
  for (const file of implicitFiles) writeSource(root, file.path, file.source);
  writeSource(repo, 'package.json', '{}');
  const libraryRoot = path.join(root, 'library/std');
  const originalStat = fs.statSync;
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
    assert.deepEqual(cold.files, expected);
    const plan = planWorkspaceExecution(cold, cache);
    assert.deepEqual(plan.files, expected);

    fs.unlinkSync(path.join(root, B));
    const fresh = readSnapshot(input);
    assert.deepEqual(
      fresh.files,
      cold.files.filter((file) => file.path !== B),
    );
    assert.deepEqual(planWorkspaceExecution(cold, cache), plan);
    assert.throws(() => planWorkspaceExecution(fresh, cache), {
      code: 'source.import',
      message: `Unresolved import "std/probe/b" from "${ENTRY}"`,
    });
    writeSource(root, B, bSource);
    assert.deepEqual(readSnapshot(input), cold);
  } finally {
    stat.mock.restore();
  }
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
      [ENTRY, ...implicitPaths, A, B, Z],
    );
    verifyReadAndPlan(
      path.join(temp, 'included'),
      ['assets/**/*.ashfox', Z],
      [ENTRY, Z, ...implicitPaths, A, B],
    );
    verifySingleMapPrecedence(path.join(temp, 'existing'));
    verifyNoOverrides(path.join(temp, 'absent'));
    verifyIncludedChange(path.join(temp, 'final'));
    const diskRoot = path.join(temp, 'disk');
    fs.mkdirSync(diskRoot);
    const result = spawnSync(
      process.execPath,
      [
        '-r',
        path.resolve(__dirname, '../../../../scripts/tests/tsRegister.js'),
        __filename,
        '--disk-stdlib',
      ],
      { cwd: diskRoot, encoding: 'utf8', timeout: 45_000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    console.log(
      'stdlib overrides: precedence, cold/warm plan parity and descriptor consistency pass',
    );
  }
} finally {
  globalThis.ASHFOX_STD_LIBRARY = original;
  fs.rmSync(temp, { recursive: true, force: true });
}
