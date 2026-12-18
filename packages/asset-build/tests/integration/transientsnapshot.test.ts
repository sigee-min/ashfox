import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildStandaloneWorkspace,
  collectModelCueTarget,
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
  type DeliveryTargetOptions,
} from '@ashfox/engine-core';
import { executeWorkerTask as checkModel } from '@ashfox/asset-build/entries/model';
import { executeWorkerTask as checkSound } from '@ashfox/asset-build/entries/sound';
import { executeWorkerTask as checkSprite } from '@ashfox/asset-build/entries/sprite';
import { executeWorkerTask as checkStructure } from '@ashfox/asset-build/entries/structure';
import { executeWorkerTask as checkVfx } from '@ashfox/asset-build/entries/vfx';
import { compileDirectoryWorkspace } from '../../../../packages/engine-core/tests/support/camera';
import { makeTransientSnapshot } from '../../../../packages/asset-build/src/bundle/compile';
import { BuildFailure } from '../../../../packages/asset-build/src/bundle/contract';
import {
  failureFromDiagnostics,
  failureMessage,
} from '../../../../packages/asset-build/src/bundle/failure';
import {
  DOMAIN_BUILD_ENTRIES,
  DOMAIN_DESCRIPTORS,
  DOMAIN_NAME_TO_KIND,
  FULL_PUBLIC_BUILD_ENTRY,
  FULL_PUBLIC_ENGINE_ENTRY,
  resolveDomainBuildEntry,
} from '../../../../packages/asset-build/src/entries/table';
import { planWorkspaceExecution } from '../../../../packages/asset-build/src/node/entryPlan';
import { entrySelectorKey } from '../../../../packages/asset-build/src/node/planLayout';
import { directoryCompilationExportsCheck } from '../../../../packages/engine-core/src/compiler/directory/workspace';
import { resolveStdLibraryFiles } from '../../../../packages/asset-build/src/node/stdlib';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';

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
    assertWorkspaceFailure({ ...target, unused: true });
    if ('namespace' in target) {
      const { namespace: _n, ...noNs } = target;
      const { modelPath: _m, ...noPath } = target;
      assertWorkspaceFailure(noNs);
      assertWorkspaceFailure(noPath);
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
  for (const format of ['__proto__', 'unknown']) {
    assertWorkspaceFailure({ ...contractIdentity, format }, '/exports/0/format');
  }
  for (const [kind, format, attributes, message] of [
    ['sprite', 'png', { path: 'marker' }, 'path is not supported for png'],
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
    plan(exports).entriesByKey.get(entrySelectorKey(entry))?.targets,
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
  const configuration = '{}';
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
  for (const task of [
    { ...input, kind: 'check-entry' },
    { ...input, kind: 'build-model', targets },
  ] as readonly WorkerTaskInput[]) {
    await assert.rejects(executeWorkerTask(task), assertFailure(expected));
  }
};

const assertModelReply = async () => {
  const input = fixture('models', 'tideline_heron');
  const { configuration, sourcePath, files } = input;
  assertSnapshot(configuration, files);
  await assertInvalidConfigurations(files);
  const compiled = compileDirectoryWorkspace(configuration, files);
  assert.ok(compiled.ok && compiled.products[0]?.kind === 'model');
  const product = compiled.products[0];
  assertPlanTargets(input, product.entry, [formatOptions[6], formatOptions[4]], { format: 'wav' });
  const reply = await executeWorkerTask({ kind: 'check-entry', configuration, files });
  assert.deepEqual(reply, {
    kind: 'check-entry',
    productKind: 'model',
    entry: product.entry,
    cueSummary: collectModelCueTarget(
      product.entry.entryName,
      product.sourcePath,
      product.model,
      product.hooks,
      product.telemetry?.anchors?.map((a) => a.id),
    ),
  });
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
  await assert.rejects(
    executeWorkerTask({ kind: 'check-entry', configuration, files: broken }),
    assertFailure(failureFromDiagnostics(invalid.diagnostics)),
  );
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
  const worldFiles = resolveStdLibraryFiles([
    {
      path: 'reply_world.ashfox',
      source:
        'ashfox 1\nworld reply_world { terrain { size = 128u; chunk_size = 64u; seed = 9; } }',
    },
  ]);
  const { configJson: worldCfg } = buildStandaloneWorkspace({
    entries: [{ name: 'reply_world', path: 'reply_world.ashfox' }],
    filePaths: worldFiles.map((f) => f.path),
  });
  const task = { kind: 'check-entry', configuration: worldCfg, files: worldFiles } as const;
  assert.deepEqual(await executeWorkerTask(task), {
    kind: 'check-entry',
    productKind: 'world',
    entry: { packageName: 'standalone', entryName: 'reply_world' },
  });
  await assert.rejects(checkModel(task), BuildFailure);
};

const assertDomainRegistrySchema = async () => {
  const expectedKinds = ['model', 'sprite', 'vfx', 'sound', 'structure', 'world', 'pack', 'std'];
  const expectedNames = [
    'models',
    'sprites',
    'vfx',
    'sounds',
    'structures',
    'worlds',
    'packs',
    'std',
  ];
  assert.deepEqual(Object.keys(DOMAIN_DESCRIPTORS), expectedKinds);
  assert.deepEqual(Object.keys(DOMAIN_BUILD_ENTRIES), expectedKinds);
  assert.deepEqual(Object.keys(DOMAIN_NAME_TO_KIND), expectedNames);
  const entries = Object.values(DOMAIN_BUILD_ENTRIES);
  assert.equal(new Set(entries).size, expectedKinds.length, 'entry specifiers must be unique');
  const productTasks = Object.values(DOMAIN_DESCRIPTORS)
    .filter((d) => d.isProduct)
    .map((d) => d.taskKind);
  assert.deepEqual(productTasks, [
    'build-model',
    'build-sprite',
    'build-vfx',
    'build-sound',
    'build-structure',
    'build-world',
  ]);
  assert.equal(new Set(productTasks).size, 6, 'task kinds must be unique');
  assert.equal(resolveDomainBuildEntry('unknown'), FULL_PUBLIC_BUILD_ENTRY);
  assert.equal(resolveDomainBuildEntry('std', {}), FULL_PUBLIC_ENGINE_ENTRY);
  await assert.rejects(
    checkModel({ kind: 'build-sprite', configuration: '{}', files: [], targets: [] }),
    { code: 'build.worker', exitCode: 3 },
  );
  await assert.rejects(
    checkSprite({ kind: 'build-vfx', configuration: '{}', files: [], targets: [] }),
    { code: 'build.worker', exitCode: 3 },
  );
};

const main = async () => {
  await assertDomainRegistrySchema();
  await assertCheckReplies();
  assertCompatibilityMatrix();
  assertOptionBoundaries();
  await waitForMeshoptEncoder();
  await assertModelReply();
};

main().catch((error) => {
  process.stderr.write(String(error instanceof Error ? error.stack : error) + '\n');
  process.exitCode = 1;
});
