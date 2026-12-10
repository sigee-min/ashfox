import assert from 'node:assert/strict';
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
  rig contract R { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S implements R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  surface contract SC { chart part box { coverage = opaque; } material = opaque; }
  surface skin: SC { material = opaque; texture atlas {
    density = 2; background = void; background_alpha = 255;
    palette { void = #282828; tone = (z.Tone.dark, #435466, b.Tone.light); }
    chart part box { fill = tone; }
  } }
  component C { requires rig s: R; requires surface u: SC; bind bone root to s.root;
    geometry { bone root { cube part { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.part; } } }
  }
  use C as main { s = R; u = skin; }
}
`;

const bundled = {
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
      version: 2,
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
];
const directories = ['library/std', 'library/std/probe', 'library/std/unused'];
const opened = [A, Z, UNUSED].sort();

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
    assert.ok(fs.existsSync(path.join(cache.directory, 'std-imp-std-probe.json')));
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

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-std-overrides-')));
const original = globalThis.ASHFOX_STD_LIBRARY;
try {
  globalThis.ASHFOX_STD_LIBRARY = bundled;
  verifyReadAndPlan(path.join(temp, 'virtual'), ['assets/**/*.ashfox'], [], [ENTRY, A, B, Z]);
  verifyReadAndPlan(path.join(temp, 'included'), ['assets/**/*.ashfox', Z], [], [ENTRY, Z, A, B]);
  verifyReadAndPlan(
    path.join(temp, 'ignored'),
    ['assets/**/*.ashfox'],
    ['library/std/**'],
    [ENTRY, A, B, Z],
  );
  verifySingleMapPrecedence(path.join(temp, 'existing'));
  verifyNoOverrides(path.join(temp, 'absent'));
  verifyFailureBoundary(path.join(temp, 'failure'));
  console.log(
    'stdlib overrides: single disk walk, precedence, cold/warm plan parity and sealed source boundaries pass',
  );
} finally {
  globalThis.ASHFOX_STD_LIBRARY = original;
  fs.rmSync(temp, { recursive: true, force: true });
}
