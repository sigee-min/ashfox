import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildStandaloneWorkspace,
  collectModelCueTarget,
  computeWorkspaceHash,
  readDirectoryWorkspace,
  supportsDeliveryFormat,
  validateAssetDeclarations,
  SourceFailureError,
  SpriteInputError,
  vfxExportWarnings,
  waitForMeshoptEncoder,
  type DirectoryFile,
  type DirectoryWorkspace,
  type DirectoryExport,
  type DeclaredAssetKind,
  type DeclaredOutputSpec,
  type DeliveryTargetOptions,
} from '@ashfox/engine-core';
import { executeWorkerTask as checkModel } from '@ashfox/asset-build/entries/model';
import { executeWorkerTask as checkSound } from '@ashfox/asset-build/entries/sound';
import { executeWorkerTask as checkSprite } from '@ashfox/asset-build/entries/sprite';
import { executeWorkerTask as checkStructure } from '@ashfox/asset-build/entries/structure';
import { executeWorkerTask as checkVfx } from '@ashfox/asset-build/entries/vfx';
import { worldReplyTask } from './support/worldreply';
import { compileDirectoryWorkspace } from '../../../../packages/engine-core/tests/support/camera';
import { makeTransientSnapshot } from '../../../../packages/asset-build/src/bundle/compile';
import { BuildFailure, type Artifact } from '../../../../packages/asset-build/src/bundle/contract';
import type { DeliveryTarget } from '../../../../packages/asset-build/src/bundle/delivery/contract';
import {
  deliverProductTarget,
  PRODUCT_DELIVERY_REGISTRY,
} from '../../../../packages/asset-build/src/bundle/delivery/registry';
import {
  failureFromDiagnostics,
  failureMessage,
} from '../../../../packages/asset-build/src/bundle/failure';
import {
  planWorkspaceExecution,
  type PlannedEntry,
} from '../../../../packages/asset-build/src/node/entryPlan';
import { toTargetSpecs } from '../../../../packages/asset-build/src/node/entryBuild';
import { entrySelectorKey } from '../../../../packages/asset-build/src/node/planLayout';
import { directoryCompilationExportsCheck } from '../../../../packages/engine-core/src/compiler/directory/hooks';
import { computeModelWorkspaceHash } from '../../../../packages/asset-build/src/node/modelHash';
import { resolveStdLibraryFiles } from '../../../../packages/asset-build/src/node/stdlib';
import {
  executeWorkerTask,
  type TargetExportSpec,
} from '../../../../packages/asset-build/src/node/workerTask';

type WorkerTaskInput = Parameters<typeof executeWorkerTask>[0];

const targets = [
  { name: 'primary', format: 'glb', directory: 'dist/primary' },
  { name: 'secondary', format: 'glb', directory: 'dist/secondary' },
] as const;
const noCache = { enabled: false, directory: '', fingerprint: 'transient-test' };

const fixture = (folder: string, name: string) => {
  const sourcePath = `assets/${folder}/${name}.ashfox`;
  const source = fs
    .readFileSync(path.join(__dirname, '../../../../docs/showcase', sourcePath), 'utf8')
    .replace(/  (?:import .* as quay;|place quay\.QuayBeacon .*})\n/g, '');
  const files = resolveStdLibraryFiles([{ path: sourcePath, source }]);
  const { configJson } = buildStandaloneWorkspace({
    entries: [{ name, path: sourcePath }],
    filePaths: files.map((file) => file.path),
  });
  return { configuration: `\n${configJson}\n`, files, sourcePath };
};

// Each test row supplies every supported option, including falsy values. The oracle is
// the published compatibility contract, not a projection of the implementation table.
const formatOptions = [
  { format: 'png' },
  { format: 'wav' },
  { format: 'java_structure' },
  { format: 'glb', modelPath: 'props/marker' },
  { format: 'geckolib5', namespace: 'demo', modelPath: 'props/marker' },
  { format: 'bedrock', namespace: 'demo', modelPath: 'props/marker' },
  {
    format: 'java_block',
    namespace: 'demo',
    modelPath: 'props/marker',
    parent: 'minecraft:block/block',
    guiLight: 'front',
    ambientOcclusion: false,
  },
] as const satisfies readonly DeliveryTargetOptions[];

const expectedFormats: Readonly<
  Record<DeclaredAssetKind, readonly DeliveryTargetOptions['format'][]>
> = {
  model: ['glb', 'java_block', 'geckolib5', 'bedrock'],
  sprite: ['png'],
  sound: ['wav'],
  structure: ['java_structure', 'glb'],
  vfx: ['glb'],
  world: ['glb'],
};

type AssertNever<T extends never> = T;
type BadOptions =
  | { format: 'java_block'; namespace: string }
  | { format: 'bedrock'; modelPath: string }
  | { format: 'geckolib5' }
  | { format: 'png'; modelPath: string }
  | { format: 'wav'; namespace: string }
  | { format: 'java_structure'; ambientOcclusion: boolean }
  | { format: 'glb'; namespace: string }
  | { format: 'bedrock'; namespace: string; modelPath: string; parent: string };
type ExportIdentity = Pick<DirectoryExport, 'name' | 'entry' | 'directory'>;
type DirectorySealed = AssertNever<Extract<BadOptions & ExportIdentity, DirectoryExport>>;
type DeliverySealed = AssertNever<Extract<BadOptions & ExportIdentity, DeliveryTarget>>;
type WorkerSealed = AssertNever<Extract<BadOptions & ExportIdentity, TargetExportSpec>>;
type DeclarationSealed = AssertNever<
  Extract<
    { format: 'png'; namespace: string } | { format: 'glb'; modelPath: string; parent: string },
    DeclaredOutputSpec
  >
>;
type ModelKindSealed = AssertNever<
  Extract<{ format: 'wav'; name: string }, DeliveryTarget<'model'>>
>;

const contractEntry = { packageName: 'standalone', entryName: 'marker' };
const contractIdentity = { name: 'marker', entry: contractEntry, directory: 'dist/marker' };
const contractWorkspace = buildStandaloneWorkspace({
  entries: [{ name: 'marker', path: 'assets/models/marker.ashfox' }],
  filePaths: ['assets/models/marker.ashfox'],
}).directoryWorkspace;
const configFor = (target: unknown) => JSON.stringify({ ...contractWorkspace, exports: [target] });

const assertDeclarationFailure = (action: () => unknown, message: string) =>
  assert.throws(
    action,
    (error: unknown) =>
      error instanceof SourceFailureError &&
      error.diagnostics[0]?.code === 'declaration.contract' &&
      error.message === message,
  );

const assertCompatibilityMatrix = () => {
  for (const options of formatOptions) {
    const target = { ...contractIdentity, ...options };
    const config = readDirectoryWorkspace(configFor(target));
    assert.deepEqual(config.exports, [target]);
    for (const [kind, formats] of Object.entries(expectedFormats) as [
      DeclaredAssetKind,
      readonly string[],
    ][]) {
      const allowed = formats.includes(options.format);
      assert.equal(
        supportsDeliveryFormat(kind, options.format),
        allowed,
        `${kind}/${options.format}`,
      );
      const validate = () =>
        validateAssetDeclarations(
          kind,
          [{ format: options.format, attributes: {} }],
          [],
          'marker.ashfox',
        );
      const check = () =>
        directoryCompilationExportsCheck(
          config,
          new Map([[entrySelectorKey(contractEntry), { kind }]]),
          () => undefined,
          entrySelectorKey,
        );
      if (allowed) {
        assert.deepEqual(validate().outputs, [{ format: options.format }]);
        assert.doesNotThrow(check);
      } else {
        assertDeclarationFailure(
          validate,
          `Output format "${options.format}" does not match ${kind} asset`,
        );
        assert.throws(check, { message: 'Export format does not match entry kind: marker' });
      }
    }
  }
};

const assertWorkspaceFailure = (target: unknown, pointer = '/exports/0') =>
  assert.throws(
    () => readDirectoryWorkspace(configFor(target)),
    (error: unknown) =>
      error instanceof SpriteInputError &&
      error.detail.code === 'workspace.config' &&
      error.detail.pointer === pointer,
  );

const assertOptionBoundaries = () => {
  for (const options of formatOptions) {
    const target = { ...contractIdentity, ...options };
    for (const [key, value] of Object.entries(formatOptions[6])) {
      if (!Object.hasOwn(options, key)) {
        assertWorkspaceFailure({ ...target, [key]: value });
      }
    }
    assertWorkspaceFailure({ ...target, unused: true });
    if ('namespace' in target) {
      const { namespace: _namespace, ...missingNamespace } = target;
      const { modelPath: _modelPath, ...missingPath } = target;
      assertWorkspaceFailure(missingNamespace);
      assertWorkspaceFailure(missingPath);
    }
  }
  for (const override of [
    { namespace: '' },
    { parent: null },
    { guiLight: 'top' },
    { ambientOcclusion: 0 },
  ]) {
    assertWorkspaceFailure({ ...contractIdentity, ...formatOptions[6], ...override });
  }
  assertWorkspaceFailure(
    { ...contractIdentity, format: 'glb', modelPath: '' },
    '/exports/0/modelPath',
  );
  for (const format of [['glb'], '__proto__', 'unknown']) {
    assertWorkspaceFailure({ ...contractIdentity, format }, '/exports/0/format');
  }
  for (const [kind, format, attributes, message] of [
    ['sprite', 'png', { path: 'marker' }, 'path is not supported for png'],
    ['sound', 'wav', { namespace: 'demo' }, 'namespace requires Minecraft model format'],
    ['sound', 'wav', { namespace: undefined }, 'namespace requires Minecraft model format'],
    ['model', 'glb', { namespace: 'demo' }, 'namespace requires Minecraft model format'],
    [
      'model',
      'java_block',
      { parent: 'minecraft:block/block' },
      'Unknown output attribute "parent"',
    ],
  ] as const) {
    assertDeclarationFailure(
      () => validateAssetDeclarations(kind, [{ format, attributes }], [], 'marker.ashfox'),
      message,
    );
  }
};

const assertPlanTargets = (
  input: ReturnType<typeof fixture>,
  entry: DirectoryExport['entry'],
  options: readonly DeliveryTargetOptions[],
  invalid: DeliveryTargetOptions,
) => {
  const config: DirectoryWorkspace = readDirectoryWorkspace(input.configuration);
  const exports = options.map((option, index) => ({
    ...option,
    entry,
    name: `target_${index}`,
    directory: `dist/target_${index}`,
  }));
  const plan = (targets: readonly DirectoryExport[]) =>
    planWorkspaceExecution(
      makeTransientSnapshot(JSON.stringify({ ...config, exports: targets }), input.files),
      noCache,
    );
  assert.deepEqual(
    toTargetSpecs(plan(exports)).get(entrySelectorKey(entry)),
    exports.map(({ entry: _entry, ...target }) => target),
  );
  assert.throws(
    () => plan([{ ...invalid, entry, name: 'wrong', directory: 'dist/wrong' }]),
    (error: unknown) =>
      error instanceof BuildFailure &&
      error.code === 'export.format' &&
      error.message === 'Export format does not match entry kind: wrong',
  );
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
      { ...input, kind: 'build-sprite', targets: [{ ...targets[0], format: 'png' }] },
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
  const input = fixture('vfx', 'spore_bloom');
  const { configuration, files } = input;
  const compiled = compileDirectoryWorkspace(configuration, files);
  assert.ok(compiled.ok);
  const product = compiled.products[0];
  assert.ok(product?.kind === 'vfx');
  assertPlanTargets(input, product.entry, [{ format: 'glb' }, formatOptions[3]], { format: 'png' });
  const wrong = { name: 'wrong', format: 'png', directory: 'dist/wrong' } as const;
  const formatFailure = (error: unknown) =>
    error instanceof BuildFailure && error.code === 'export.format' && error.message === 'wrong';
  await assert.rejects(deliverProductTarget(wrong, product, { buildKey: '' }), formatFailure);
  await assert.rejects(
    executeWorkerTask({ kind: 'build-vfx', configuration, files, targets: [wrong] }),
    formatFailure,
  );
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
  const input = fixture('models', 'tideline_heron');
  const { configuration, sourcePath, files } = input;
  assertSnapshot(configuration, files);
  assertSnapshot(configuration, []);
  await assertInvalidConfigurations(files);
  const compiled = compileDirectoryWorkspace(configuration, files);
  assert.ok(compiled.ok);
  const product = compiled.products[0];
  assert.ok(product?.kind === 'model');
  assertPlanTargets(input, product.entry, [formatOptions[6], formatOptions[4]], { format: 'wav' });
  await assert.rejects(
    deliverProductTarget({ name: 'wrong', format: 'wav' }, product, { buildKey: '' }),
    (error: unknown) =>
      error instanceof BuildFailure && error.code === 'export.format' && error.message === 'wrong',
  );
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
      ? {
          ...file,
          source: file.source.replace('skeleton = HeroFrame', 'skeleton = MissingSkeleton'),
        }
      : file,
  );
  const invalid = compileDirectoryWorkspace(configuration, broken);
  assert.ok(!invalid.ok);
  assert.throws(() => hash(broken), assertFailure(failureFromDiagnostics(invalid.diagnostics)));
  assert.equal(hash(files), expected, 'failure cannot affect the next successful probe');
};

const assertCheckReplies = async () => {
  for (const [kind, folder, name, narrow] of [
    ['model', 'models', 'tideline_heron', checkModel],
    ['sound', 'sounds', 'ferry_bell', checkSound],
    ['sprite', 'sprites', 'seed_pouch', checkSprite],
    ['structure', 'structures', 'kiln_hall', checkStructure],
    ['vfx', 'vfx', 'spore_bloom', checkVfx],
  ] as const) {
    const { configuration, files } = fixture(folder, name);
    const task = { kind: 'check-entry', configuration, files } as const;
    const full = await executeWorkerTask(task);
    assert.equal(full.kind, 'check-entry');
    assert.equal(full.productKind, kind);
    assert.deepEqual(await narrow(task), full, kind);
    const compiled = compileDirectoryWorkspace(configuration, files);
    assert.ok(compiled.ok);
    const product = compiled.products[0]!;
    const base = { kind: 'check-entry', productKind: kind, entry: product.entry };
    if (product.kind === 'structure')
      assert.deepEqual(full, { ...base, audit: product.structure.audit });
    if (product.kind === 'vfx')
      assert.deepEqual(full, { ...base, warnings: vfxExportWarnings(product) });
    if (kind === 'sprite' || kind === 'sound') assert.deepEqual(full, base);
    await assert.rejects(narrow({ ...task, files: [] }), BuildFailure);
  }
  const { configuration, files } = worldReplyTask();
  const task = { kind: 'check-entry', configuration, files } as const;
  assert.deepEqual(await executeWorkerTask(task), {
    kind: 'check-entry',
    productKind: 'world',
    entry: { packageName: 'standalone', entryName: 'reply_world' },
  });
  await assert.rejects(checkModel(task), BuildFailure);
};

const main = async () => {
  await assertCheckReplies();
  assertCompatibilityMatrix();
  assertOptionBoundaries();
  await waitForMeshoptEncoder();
  await assertModelHash();
  await assertVfxOutput();
};

main().catch((error) => {
  process.stderr.write(String(error instanceof Error ? error.stack : error) + '\n');
  process.exitCode = 1;
});
