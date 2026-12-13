import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BuildFailure,
  loadBundledStdLibrary,
  readSnapshot,
  validateDeclaredSnapshotFiles,
  type Snapshot,
} from '@ashfox/asset-build';
import {
  declaredFiles,
  readDirectoryWorkspace,
  sourceFailures,
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
  type SourceFailure,
} from '@ashfox/engine-core';
import {
  CAMERA_STD_PATH,
  compileDirectoryWorkspace,
  getCameraStdSource,
} from '../../../../packages/engine-core/tests/support/camera';
import { INDEX_PATH, INDEX_SOURCE } from '../../../../packages/engine-core/tests/support/defaults';
import type { DiskCacheContext } from '../../../../packages/asset-build/src/node/diskCache';
import { planWorkspaceExecution } from '../../../../packages/asset-build/src/node/entryPlan';

// Literal contract boundaries intentionally independent of production constants.
const MAX_FILES = 512;
const MAX_BYTES = 8 * 1024 * 1024;
const spritePath = (i: number): string => `assets/sprites/sprite_${i}.ashfox`;
const spriteSource = (i: number): string => {
  const color = (0xe2a600 + i).toString(16);
  const prefix = `ashfox 1
sprite sprite_${i} {
  export material m { ramp { mode = auto; base = #${color}; preset = warm; } }
  profile = item; canvas = (128px, 128px);
  ellipse b { cx = 64px; cy = 64px; rx = 48px; ry = 48px; material = m; shade { form = round; light = top_left; contrast = 2; } }
}
// `;
  const remaining = MAX_BYTES / MAX_FILES - Buffer.byteLength(prefix);
  return prefix + 'é'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
};

const workspaceJson = (count: number): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'source_budget',
    packages: [
      {
        name: 'sprites',
        root: 'assets/sprites',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: Array.from({ length: count }, (_, i) => ({
            name: `sprite_${i}`,
            path: `sprite_${i}.ashfox`,
          })),
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

const makeSnapshot = (root: string, files: readonly DirectoryFile[]): Snapshot => {
  const configuration = workspaceJson(files.length);
  return {
    input: path.join(root, '.ashfoxworkspace'),
    root,
    config: readDirectoryWorkspace(configuration),
    configuration,
    files,
    hash: 'test',
  };
};

const withoutEncoding = (run: () => void): void => {
  const encode = TextEncoder.prototype.encode;
  TextEncoder.prototype.encode = () => {
    throw new Error('Unexpected UTF-8 buffer allocation during declared-file validation');
  };
  try {
    run();
  } finally {
    TextEncoder.prototype.encode = encode;
  }
};

const assertAccepted = (snapshot: Snapshot, cache: DiskCacheContext): void => {
  withoutEncoding(() => {
    const canonical = declaredFiles(snapshot.config, snapshot.files);
    const planned = validateDeclaredSnapshotFiles(snapshot.config, snapshot.files);
    assert.equal(canonical.size, snapshot.files.length);
    assert.equal(planned.size, canonical.size);
    for (const file of snapshot.files) {
      assert.equal(canonical.get(file.path), file);
      assert.equal(planned.get(file.path), file);
    }
  });
  const compiled = compileDirectoryWorkspace(snapshot.configuration, snapshot.files);
  assert.ok(compiled.ok, compiled.ok ? undefined : compiled.diagnostics[0]?.message.slice(0, 1000));
  const planned = planWorkspaceExecution(snapshot, cache);
  assert.equal(planned.entries.length, snapshot.files.length);
  assert.equal(compiled.products.length, planned.entries.length);
  assert.equal(compiled.sourceHash, planned.sourceHash);
  assert.equal(compiled.buildKey, planned.buildKey);
};

const assertRejected = (
  snapshot: Snapshot,
  cache: DiskCacheContext,
  expected: SourceFailure,
): void => {
  const matchesNode = (error: unknown): boolean => {
    assert.ok(error instanceof BuildFailure);
    assert.equal(error.code, expected.code);
    assert.equal(error.exitCode, 1);
    const { file, ...rest } = expected;
    assert.deepEqual(error.diagnostics, [
      {
        severity: 'error',
        ...rest,
        ...(expected.code === 'source.budget' ? {} : { file }),
      },
    ]);
    return true;
  };
  withoutEncoding(() => {
    assert.throws(
      () => declaredFiles(snapshot.config, snapshot.files),
      (error: unknown) => {
        assert.deepEqual(sourceFailures(error), [expected]);
        return true;
      },
    );
    assert.throws(
      () => validateDeclaredSnapshotFiles(snapshot.config, snapshot.files),
      matchesNode,
    );
  });
  const compiled = compileDirectoryWorkspace(snapshot.configuration, snapshot.files);
  assert.equal(compiled.ok, false);
  if (!compiled.ok) assert.deepEqual(compiled.diagnostics, [expected]);
  assert.throws(() => planWorkspaceExecution(snapshot, cache), matchesNode);
};

const unexpectedRead: DirectoryFile = {
  path: spritePath(2),
  get source(): string {
    throw new Error('Source read after the workspace budget was exceeded');
  },
};

const budgetFailure: SourceFailure = {
  code: 'source.budget',
  file: '.ashfoxworkspace',
  message: 'Workspace source budget exceeded',
};

const assertVirtualSourceBudget = (snapshot: Snapshot): void => {
  // The implicit camera module has its own file count and shares the workspace byte budget.
  const cameraOwner = {
    path: spritePath(0),
    source: 'ashfox 1\nstructure probe {}',
  };
  // The workspace supplies the standard index, leaving only its camera import virtual.
  const config = readDirectoryWorkspace(workspaceJson(MAX_FILES - 1));
  const atFileLimit = [
    { path: INDEX_PATH, source: INDEX_SOURCE },
    ...Array.from({ length: MAX_FILES - 2 }, (_, i) => ({
      path: spritePath(i + 1),
      source: '',
    })),
    cameraOwner,
  ];
  const cameraStdSource = getCameraStdSource();
  const bundledLibraries = new Map([
    [virtualLibrarySpecifierFromPath(CAMERA_STD_PATH)!, cameraStdSource],
  ]);
  const effectiveFiles = declaredFiles(config, atFileLimit, bundledLibraries);
  assert.equal(effectiveFiles.size, MAX_FILES + 1);
  assert.equal(effectiveFiles.get(CAMERA_STD_PATH)?.source, cameraStdSource);

  const atByteLimit = [
    {
      path: spritePath(1),
      source: 'x'.repeat(MAX_BYTES - Buffer.byteLength(cameraOwner.source)),
    },
    cameraOwner,
  ];
  const compiled = compileDirectoryWorkspace(snapshot.configuration, atByteLimit);
  assert.equal(compiled.ok, false);
  if (!compiled.ok) assert.deepEqual(compiled.diagnostics, [budgetFailure]);
};

const assertCaseFoldedCollision = (snapshot: Snapshot, cache: DiskCacheContext): void => {
  const configuration = JSON.stringify({
    ...snapshot.config,
    include: ['library/std/**/*.ashfox'],
    packages: [
      {
        ...snapshot.config.packages[0]!,
        root: 'library/std/test',
        manifest: {
          ...snapshot.config.packages[0]!.manifest,
          entries: [{ name: 'probe', path: 'Probe.ashfox' }],
        },
      },
    ],
  });
  const config = readDirectoryWorkspace(configuration);
  const declared = { path: 'library/std/test/Probe.ashfox', source: '' };
  const virtual = { path: 'library/std/test/probe.ashfox', source: '' };
  // Both names satisfy the canonical path and inclusion rules; only their folded keys collide.
  assert.equal(declaredFiles(config, [declared]).get(declared.path), declared);
  assertRejected({ ...snapshot, config, configuration, files: [declared, virtual] }, cache, {
    code: 'source.invalid',
    file: virtual.path,
    message: `Undeclared, ignored or duplicate source: ${virtual.path}`,
  });
};

const assertPhysicalScan = (snapshot: Snapshot): void => {
  fs.mkdirSync(path.join(snapshot.root, 'assets/sprites'), { recursive: true });
  fs.writeFileSync(snapshot.input, snapshot.configuration);
  for (const file of snapshot.files)
    fs.writeFileSync(path.join(snapshot.root, file.path), file.source);
  assert.equal(readSnapshot(snapshot.input).files.length, MAX_FILES);
  const extra = path.join(snapshot.root, spritePath(MAX_FILES));
  fs.writeFileSync(extra, '');
  assert.throws(() => readSnapshot(snapshot.input), { code: 'source.budget' });
  fs.unlinkSync(extra);
  fs.appendFileSync(path.join(snapshot.root, spritePath(0)), 'x');
  assert.throws(() => readSnapshot(snapshot.input), { code: 'source.budget' });
};

const assertPhysicalProvenance = (snapshot: Snapshot): void => {
  const specifier = 'std/core/ambience/presets';
  const stdPath = virtualLibraryLogicalPath(specifier);
  const bundled = loadBundledStdLibrary().get(specifier);
  assert.ok(bundled);
  const workspace = JSON.parse(snapshot.configuration);
  workspace.include.push(stdPath);
  fs.writeFileSync(snapshot.input, JSON.stringify(workspace));
  for (const file of snapshot.files) {
    fs.writeFileSync(path.join(snapshot.root, file.path), file.source.split('// ')[0]!);
  }
  const override = path.join(snapshot.root, stdPath);
  fs.mkdirSync(path.dirname(override), { recursive: true });
  fs.writeFileSync(override, bundled);
  const files = readSnapshot(snapshot.input).files;
  assert.equal(files.find((file) => file.path === stdPath)?.source, bundled);
  fs.appendFileSync(override, '\n// workspace override\n');
  assert.throws(() => readSnapshot(snapshot.input), { code: 'source.budget' });
  fs.unlinkSync(path.join(snapshot.root, spritePath(MAX_FILES - 1)));
  assert.ok(
    readSnapshot(snapshot.input)
      .files.find((file) => file.path === stdPath)
      ?.source.includes('workspace override'),
  );
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-source-budget-'));
try {
  const cache: DiskCacheContext = {
    enabled: false,
    directory: path.join(root, 'cache'),
    fingerprint: 'source-budget-test',
  };
  const exact = makeSnapshot(
    root,
    Array.from({ length: MAX_FILES }, (_, i) => ({ path: spritePath(i), source: spriteSource(i) })),
  );
  assert.equal(
    exact.files.reduce((n, f) => n + Buffer.byteLength(f.source), 0),
    MAX_BYTES,
  );
  assertAccepted(exact, cache);
  assertPhysicalScan(exact);
  assertPhysicalProvenance(exact);
  assertVirtualSourceBudget(exact);
  assertRejected(
    { ...exact, files: Array.from({ length: MAX_FILES + 1 }, () => unexpectedRead) },
    cache,
    budgetFailure,
  );
  assertRejected(
    {
      ...exact,
      files: [
        { path: spritePath(0), source: 'é'.repeat(MAX_BYTES / 4) },
        { path: spritePath(1), source: 'é'.repeat(MAX_BYTES / 4) + 'x' },
        unexpectedRead,
      ],
    },
    cache,
    budgetFailure,
  );

  const small = makeSnapshot(root, exact.files.slice(0, 2));
  assertAccepted(small, cache);
  for (const invalidPath of [
    spritePath(2),
    spritePath(0),
    'assets/sprites/SPRITE_0.ashfox',
    `library/std/test/${'a'.repeat(241)}.ashfox`,
  ]) {
    assertRejected(
      { ...small, files: [...small.files, { path: invalidPath, source: '' }] },
      cache,
      {
        code: 'source.invalid',
        file: invalidPath,
        message: `Undeclared, ignored or duplicate source: ${invalidPath}`,
      },
    );
  }
  assertRejected({ ...small, files: small.files.slice(0, 1) }, cache, {
    code: 'source.missing',
    file: spritePath(1),
    message: `Missing source: ${spritePath(1)}`,
  });
  assertCaseFoldedCollision(small, cache);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

process.stdout.write('sourcebudget: Node and pure directory validation parity passed\n');
