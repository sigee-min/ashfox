import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildStandaloneWorkspace,
  collectModelCueTarget,
  compileDirectoryWorkspace,
  computeWorkspaceHash,
  readDirectoryWorkspace,
  vfxExportWarnings,
  waitForMeshoptEncoder,
  type DirectoryFile,
} from '@ashfox/engine-core';
import { makeTransientSnapshot } from '../../../../packages/asset-build/src/bundle/compile';
import type { Artifact } from '../../../../packages/asset-build/src/bundle/contract';
import {
  deliverProductTarget,
  PRODUCT_DELIVERY_REGISTRY,
} from '../../../../packages/asset-build/src/bundle/delivery/registry';
import {
  failureFromDiagnostics,
  failureMessage,
} from '../../../../packages/asset-build/src/bundle/failure';
import type { PlannedEntry } from '../../../../packages/asset-build/src/node/entryPlan';
import { computeModelWorkspaceHash } from '../../../../packages/asset-build/src/node/modelHash';
import { resolveStdLibraryFiles } from '../../../../packages/asset-build/src/node/stdlib';
import {
  executeWorkerTask,
  type WorkerTaskInput,
} from '../../../../packages/asset-build/src/node/workerTask';

const targets = [
  { name: 'primary', format: 'glb', directory: 'dist/primary' },
  { name: 'secondary', format: 'glb', directory: 'dist/secondary' },
] as const;
const noCache = { enabled: false, directory: '', fingerprint: 'transient-test' };

const fixture = (folder: string, name: string) => {
  const sourcePath = `assets/${folder}/${name}.ashfox`;
  const source = fs.readFileSync(path.join(__dirname, '../../../../showcase', sourcePath), 'utf8');
  const files = resolveStdLibraryFiles([{ path: sourcePath, source }]);
  const { configJson } = buildStandaloneWorkspace({
    entries: [{ name, path: sourcePath }],
    filePaths: files.map((file) => file.path),
  });
  return { configuration: `\n${configJson}\n`, files, sourcePath };
};

const assertSnapshot = (configuration: string, files: readonly DirectoryFile[]) => {
  const snapshot = makeTransientSnapshot(configuration, files);
  assert.deepEqual(Object.keys(snapshot).sort(), [
    'config',
    'configuration',
    'files',
    'hash',
    'input',
    'root',
  ]);
  assert.equal(snapshot.input, '.ashfoxworkspace');
  assert.equal(snapshot.root, '');
  assert.equal(snapshot.hash, '');
  assert.equal(snapshot.configuration, configuration);
  assert.equal(snapshot.files, files, 'construction must not copy or reorder source files');
  assert.deepEqual(snapshot.config, readDirectoryWorkspace(configuration));
  assert.ok(Object.isFrozen(snapshot.config));
};

const assertFailure = (expected: unknown) => (actual: unknown) => {
  assert.deepEqual(failureMessage(actual), failureMessage(expected));
  return true;
};

const assertInvalidConfigurations = async (files: readonly DirectoryFile[]) => {
  for (const configuration of ['{', '{}']) {
    let expected: unknown;
    assert.throws(
      () => readDirectoryWorkspace(configuration),
      (error) => {
        expected = error;
        return true;
      },
    );
    assert.throws(() => makeTransientSnapshot(configuration, files), assertFailure(expected));
    const input = { configuration, files };
    const tasks: readonly WorkerTaskInput[] = [
      { ...input, kind: 'check-entry' },
      { ...input, kind: 'build-model', targets },
      { ...input, kind: 'build-sprite', targetNames: ['primary'] },
      { ...input, kind: 'build-structure', targets },
      { ...input, kind: 'build-vfx', targets },
    ];
    for (const task of tasks) {
      await assert.rejects(executeWorkerTask(task), assertFailure(expected));
    }
  }
};

const fileHashes = (files: readonly Artifact[]) =>
  files.map((file) => [file.path, createHash('sha256').update(file.bytes).digest('hex')]);

const assertVfxOutput = async () => {
  const { configuration, files } = fixture('vfx', 'hearth_embers');
  const compiled = compileDirectoryWorkspace(configuration, files);
  assert.ok(compiled.ok);
  const product = compiled.products[0];
  assert.ok(product?.kind === 'vfx');
  const reply = await executeWorkerTask({ kind: 'build-vfx', configuration, files, targets });
  assert.ok(reply.kind === 'build-entry' && reply.productKind === 'vfx');
  assert.deepEqual(reply.metadata, PRODUCT_DELIVERY_REGISTRY.vfx.buildMetadata(product));
  const expected = await Promise.all(
    targets.map((target) => deliverProductTarget(target, product, { buildKey: '' })),
  );
  assert.deepEqual(reply.warnings, [
    ...vfxExportWarnings(product),
    ...expected.flatMap((r) => r.warnings),
  ]);
  assert.deepEqual(
    reply.targets.map((target) => [target.targetName, fileHashes(target.files)]),
    targets.map((target, index) => [target.name, fileHashes(expected[index]!.files)]),
  );
  const missing = compileDirectoryWorkspace(configuration, []);
  assert.ok(!missing.ok);
  const failure = assertFailure(failureFromDiagnostics(missing.diagnostics));
  await assert.rejects(
    executeWorkerTask({ kind: 'check-entry', configuration, files: [] }),
    failure,
  );
  await assert.rejects(
    executeWorkerTask({ kind: 'build-vfx', configuration, files: [], targets }),
    failure,
  );
};

const assertModelHash = async () => {
  const { configuration, sourcePath, files } = fixture('models', 'wall_lantern');
  assertSnapshot(configuration, files);
  assertSnapshot(configuration, []);
  await assertInvalidConfigurations(files);
  const compiled = compileDirectoryWorkspace(configuration, files);
  assert.ok(compiled.ok);
  const product = compiled.products[0];
  assert.ok(product?.kind === 'model');
  const reply = await executeWorkerTask({ kind: 'check-entry', configuration, files });
  assert.deepEqual(reply, {
    kind: 'check-entry',
    productKind: 'model',
    entry: product.entry,
    pkgInterfaces: product.workspace.lock.packages.map((p) => ({
      name: p.name,
      interfaceHash: p.interfaceHash,
    })),
    cueSummary: collectModelCueTarget(
      product.entry.entryName,
      product.sourcePath,
      product.model,
      product.hooks,
      product.telemetry?.anchors?.map((a) => a.id),
    ),
  });
  const config = readDirectoryWorkspace(configuration);
  assert.ok(
    config.packages.some((pkg) => pkg.manifest.modules.length > 0),
    'requires an ABI probe',
  );
  const entry: PlannedEntry = {
    kind: 'model',
    entry: product.entry,
    sourcePath,
    closurePaths: files.map((file) => file.path),
    files,
    subConfigJson: configuration,
    closureHash: '',
  };
  const hash = (input: readonly DirectoryFile[]) =>
    computeModelWorkspaceHash(config, input, [entry], new Map(), noCache);
  const expected = computeWorkspaceHash(product.workspace);
  assert.equal(hash(files), expected);
  assert.equal(hash([...files].reverse()), expected);
  const broken = files.map((file) =>
    file.path === sourcePath
      ? { ...file, source: file.source.replace('prop.LanternSkeleton', 'prop.MissingSkeleton') }
      : file,
  );
  const invalid = compileDirectoryWorkspace(configuration, broken);
  assert.ok(!invalid.ok);
  assert.throws(() => hash(broken), assertFailure(failureFromDiagnostics(invalid.diagnostics)));
  assert.equal(hash(files), expected, 'failure cannot affect the next successful probe');
};

const main = async () => {
  await waitForMeshoptEncoder();
  await assertModelHash();
  await assertVfxOutput();
};

main().catch((error) => {
  process.stderr.write(String(error instanceof Error ? error.stack : error) + '\n');
  process.exitCode = 1;
});
