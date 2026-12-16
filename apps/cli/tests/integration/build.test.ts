import { commandOutput } from './support/observecheck';
import {
  ACTOR_SKIN_MODULE,
  MODULAR_ACTOR_SOURCE,
} from '../../../../packages/asset-build/tests/integration/support/actor';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { mock } from 'node:test';
import {
  buildStandaloneWorkspace,
  elaborateModelVariants,
  openAssetProject,
  openCompiledModelProject,
  ownedCopy,
  type DirectoryFile,
} from '@ashfox/engine-core';
import { compileDirectoryWorkspace } from '../../../../packages/engine-core/tests/support/camera';
import { deliverProductTarget } from '../../../../packages/asset-build/src/bundle/delivery/registry';
import { resolveStdLibraryFiles } from '../../../../packages/asset-build/src/node/stdlib';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';
// Override the test runner's single worker to exercise pool cancellation.
const parallelJobs = String(os.availableParallelism());
process.env.ASHFOX_JOBS = parallelJobs;
const root = path.resolve(__dirname, '../../../..');
const cli = path.join(__dirname, '../../dist/ashfox.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-cli-'));
const project = path.join(temp, 'project');
fs.mkdirSync(path.join(project, 'assets/models'), { recursive: true });
fs.mkdirSync(path.join(project, 'assets/sprites'), { recursive: true });
fs.mkdirSync(path.join(project, 'assets/sounds'), { recursive: true });
fs.copyFileSync(
  path.join(root, 'docs/showcase/assets/models/tideline_heron.ashfox'),
  path.join(project, 'assets/models/tideline_heron.ashfox'),
);
fs.copyFileSync(
  path.join(root, 'docs/showcase/assets/sprites/seed_pouch.ashfox'),
  path.join(project, 'assets/sprites/seed_pouch.ashfox'),
);
fs.copyFileSync(
  path.join(root, 'docs/showcase/assets/sounds/leaf_steps.ashfox'),
  path.join(project, 'assets/sounds/leaf_steps.ashfox'),
);
const config = path.join(project, '.ashfoxworkspace');
fs.writeFileSync(
  config,
  JSON.stringify(
    {
      format: 'ashfox-workspace',
      version: 1,
      name: 'pipeline-test',
      packages: [
        {
          name: 'models',
          root: 'assets/models',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'tideline_heron', path: 'tideline_heron.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
        {
          name: 'sprites',
          root: 'assets/sprites',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'seed_pouch', path: 'seed_pouch.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
        {
          name: 'sounds',
          root: 'assets/sounds',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'leaf_steps', path: 'leaf_steps.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: ['assets/drafts/**'],
      build: { directory: 'dist/build' },
      exports: [
        {
          name: 'tideline_heron',
          entry: { packageName: 'models', entryName: 'tideline_heron' },
          format: 'glb',
          directory: 'dist/models',
        },
        {
          name: 'seed_pouch',
          entry: { packageName: 'sprites', entryName: 'seed_pouch' },
          format: 'png',
          directory: 'dist/sprites',
        },
        {
          name: 'leaf_steps',
          entry: { packageName: 'sounds', entryName: 'leaf_steps' },
          format: 'wav',
          directory: 'dist/sounds',
        },
      ],
    },
    null,
    2,
  ),
);
const run = async (command: string, input = config, executable?: string) => {
  const child = executable
    ? spawnSync(process.execPath, [executable, command, input, '--json'], {
        encoding: 'utf8',
        timeout: 120000,
      })
    : await commandOutput([command, input, '--json'], { executable: cli });
  let reply;
  try {
    reply = JSON.parse(String(child.stdout));
  } catch (error) {
    throw new Error(child.stdout + child.stderr, { cause: error });
  }
  assert.equal(reply.format, 'ashfox-cli-result');
  assert.equal(reply.version, 1);
  assert.equal(child.stdout.trim().split('\n').length, 1);
  return { code: child.status, ...reply };
};
const success = (value: Awaited<ReturnType<typeof run>>) => {
  assert.equal(value.code, 0, JSON.stringify(value));
  assert.equal(value.ok, true);
  return value.result;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const interrupt = async (
  change: (child: import('node:child_process').ChildProcess) => void,
  jobs = parallelJobs,
) => {
  const child = spawn(process.execPath, [cli, 'build', config, '--no-cache', '--json'], {
    env: { ...process.env, ASHFOX_JOBS: jobs },
  });
  let output = '',
    errors = '';
  child.stdout.on('data', (data) => {
    output += data;
  });
  child.stderr.on('data', (data) => {
    errors += data;
  });
  const finished = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on('close', (code, signal) => resolve({ code, signal })),
  );
  const lock = path.join(project, 'dist/build/.writer');
  for (let i = 0; i < 1000 && !fs.existsSync(lock); i++) await wait(5);
  assert.ok(fs.existsSync(lock), 'worker acquired writer lock');
  await change(child);
  const exit = await finished;
  assert.equal(exit.signal, null, errors);
  return { code: exit.code, ...JSON.parse(String(output)) };
};
const lowering: typeof import('../../../../packages/engine-core/src/compiler/program/asset/hir') = require('../../../../packages/engine-core/src/compiler/program/asset/hir');
const documentValidation: typeof import('../../../../packages/engine-core/src/validation/project/validate') = require('../../../../packages/engine-core/src/validation/project/validate');
const hashing: typeof import('../../../../packages/engine-core/src/provenance/digest') = require('../../../../packages/engine-core/src/provenance/digest');
const revision = '0'.repeat(64);
const projectIdentity = { id: 'cli', revision, createdAt: '2000-01-01T00:00:00.000Z' };
const modelTarget = { name: 'lantern', format: 'glb', directory: 'dist/lantern' } as const;
const secondTarget = { ...modelTarget, name: 'lantern_other', directory: 'dist/other' };
const modelFixture = (id: string, source: string, ...modules: DirectoryFile[]) => {
  const file: DirectoryFile = { path: `assets/models/${id}.ashfox`, source };
  const files = resolveStdLibraryFiles([file, ...modules]);
  const { configJson: configuration } = buildStandaloneWorkspace({
    entries: [{ name: id, path: file.path }],
    filePaths: files.map((f) => f.path),
  });
  return { configuration, files };
};
const assertArtifactBytes = (
  actual: readonly { path: string; bytes: Uint8Array }[],
  expected: readonly { path: string; bytes: Uint8Array }[],
): void => {
  assert.deepEqual(
    actual.map((f) => f.path),
    expected.map((f) => f.path),
  );
  actual.forEach((f, i) =>
    assert.equal(Buffer.compare(f.bytes, expected[i]!.bytes), 0, `artifact changed: ${f.path}`),
  );
};
const assertSealedModelBoundary = async (source: string): Promise<void> => {
  const fixture = modelFixture('tideline_heron', source);
  const compiled = compileDirectoryWorkspace(fixture.configuration, fixture.files);
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const product = compiled.products[0]!;
  assert.equal(product.kind, 'model');
  const sourceOpened = openAssetProject({
    workspace: product.workspace,
    entry: product.entry,
    identity: projectIdentity,
  });
  assert.ok(sourceOpened.ok);
  const baseline = await deliverProductTarget(modelTarget, product, {
    buildKey: revision,
    extractLineage: true,
    resolveModelProject: () => sourceOpened,
  });
  const lowerSpy = mock.fn(lowering.buildAssetHir);
  const loweringGetter = mock.getter(lowering, 'buildAssetHir', () => lowerSpy);
  try {
    const raster = Object.values(product.model.textures).find((t) => t.pbr?.metallicRoughness)?.pbr
      ?.metallicRoughness;
    assert.ok(raster);
    const editedRgba = ownedCopy(raster.rgba);
    editedRgba[0] ^= 255;
    assert.equal(editedRgba[0], raster.rgba[0]! ^ 255);
    const opened = openCompiledModelProject(product, projectIdentity);
    assert.ok(opened.ok);
    assert.deepEqual(opened.project.build, sourceOpened.project.build);
    assert.equal(opened.project.document.scene, product.model.scene);
    assert.ok(Object.isFrozen(opened.project.document));
    const openedRaster = Object.values(opened.project.document.textures).find(
      (t) => t.pbr?.metallicRoughness,
    )?.pbr?.metallicRoughness;
    assert.ok(openedRaster);
    assert.equal(openedRaster.rgba[0], raster.rgba[0]);
    assert.notEqual(openedRaster.rgba, raster.rgba);
    const openedCopy = ownedCopy(openedRaster.rgba);
    openedCopy[0] ^= 255;
    assert.equal(openedRaster.rgba[0], raster.rgba[0]);
    const delivered = await deliverProductTarget(modelTarget, product, {
      buildKey: revision,
      extractLineage: true,
    });
    assertArtifactBytes(delivered.files, baseline.files);
    assert.deepEqual(delivered.lineageTemplate, baseline.lineageTemplate);
    assert.equal(lowerSpy.mock.callCount(), 0, 'materialization must not lower again');
    for (const forged of [
      { ...product },
      { ...product, model: { ...product.model, name: 'forged' } },
    ]) {
      const rejected = openCompiledModelProject(forged, projectIdentity);
      assert.ok(!rejected.ok);
      assert.equal(rejected.diagnostics[0]?.code, 'asset-project.unsealed-product');
    }
    const badIdentity = openCompiledModelProject(product, { ...projectIdentity, revision: '' });
    assert.ok(!badIdentity.ok);
    assert.equal(badIdentity.diagnostics[0]?.code, 'asset-project.invalid-identity');
    const validationGetter = mock.getter(
      documentValidation,
      'validateProjectDocument',
      () => () => ({
        valid: false,
        findings: [
          {
            severity: 'error',
            code: 'document.invalid_setting',
            path: 'settings',
            message: 'injected validation failure',
          },
        ],
      }),
    );
    try {
      const rejected = openCompiledModelProject(product, projectIdentity);
      assert.ok(!rejected.ok);
      assert.equal(rejected.diagnostics[0]?.code, 'asset.document.document.invalid_setting');
    } finally {
      validationGetter.mock.restore();
    }
  } finally {
    loweringGetter.mock.restore();
  }
};
const assertColdWorkerLowering = async (source: string): Promise<void> => {
  const variantSource = source
    .trimEnd()
    .replace(
      /}$/,
      '  variant intact { state = intact; }\n  variant damaged { state = damaged; }\n}',
    );
  const variants = elaborateModelVariants(variantSource, 'assets/models/bedrock_actor.ashfox');
  assert.equal(variants.length, 2);
  const directory = modelFixture('bedrock_actor', variantSource, ACTOR_SKIN_MODULE);
  const matrix = compileDirectoryWorkspace(directory.configuration, directory.files);
  assert.ok(matrix.ok, matrix.ok ? '' : JSON.stringify(matrix.diagnostics));
  assert.equal(matrix.products.length, 2);
  for (const product of matrix.products) {
    assert.equal(product.kind, 'model');
    const fromSource = openAssetProject({
      workspace: product.workspace,
      entry: product.entry,
      identity: projectIdentity,
    });
    const fromProduct = openCompiledModelProject(product, projectIdentity);
    assert.ok(fromSource.ok && fromProduct.ok);
    assert.deepEqual(fromSource.project.build, fromProduct.project.build);
  }
  const lowerSpy = mock.fn(lowering.buildAssetHir);
  const loweringGetter = mock.getter(lowering, 'buildAssetHir', () => lowerSpy);
  const hashSpy = mock.fn(hashing.sha256Digest);
  const hashGetter = mock.getter(hashing, 'sha256Digest', () => hashSpy);
  const assertHashOnce = (hash: unknown) =>
    assert.equal(hashSpy.mock.calls.filter((call) => call.result === hash).length, 1);
  try {
    for (const variant of variants) {
      const fixture = modelFixture(variant.modelId, variant.source, ACTOR_SKIN_MODULE);
      const task = { kind: 'build-model' as const, ...fixture, damageState: variant.damageState };
      lowerSpy.mock.resetCalls();
      hashSpy.mock.resetCalls();
      const single = await executeWorkerTask({ ...task, targets: [modelTarget] });
      assert.ok(single.kind === 'build-entry' && single.productKind === 'model');
      assert.equal(lowerSpy.mock.callCount(), 1, 'single-target cold lowering');
      assertHashOnce(single.targets[0]!.lineageTemplate?.productHash);
      lowerSpy.mock.resetCalls();
      hashSpy.mock.resetCalls();
      const multiple = await executeWorkerTask({ ...task, targets: [modelTarget, secondTarget] });
      assert.ok(multiple.kind === 'build-entry' && multiple.productKind === 'model');
      assert.equal(lowerSpy.mock.callCount(), 1, 'multi-target cold lowering');
      assertHashOnce(multiple.targets[0]!.lineageTemplate?.productHash);
      assert.equal(multiple.targets.length, 2);
      assertArtifactBytes(multiple.targets[0]!.files, single.targets[0]!.files);
      assert.ok(single.targets[0]!.lineageTemplate);
      assert.deepEqual(multiple.targets[0]!.lineageTemplate, single.targets[0]!.lineageTemplate);
      for (const target of multiple.targets) {
        const hooks = target.files.find((f) => f.path.endsWith('.hooks.json'));
        assert.ok(hooks);
        assert.deepEqual(
          JSON.parse(Buffer.from(hooks.bytes).toString('utf8')).damageState,
          variant.damageState,
        );
      }
    }
  } finally {
    hashGetter.mock.restore();
    loweringGetter.mock.restore();
  }
};
const main = async () => {
  const modelSource = fs.readFileSync(
    path.join(project, 'assets/models/tideline_heron.ashfox'),
    'utf8',
  );
  await assertSealedModelBoundary(modelSource);
  await assertColdWorkerLowering(MODULAR_ACTOR_SOURCE);
  const checked = success(await run('check'));
  assert.deepEqual(checked.products.map((p: { kind: string }) => p.kind).sort(), [
    'model',
    'sound',
    'sprite',
  ]);
  const first = success(await run('build'));
  const current = path.join(project, 'dist/build/current.json'),
    pointer = fs.readFileSync(current);
  const verified = success(await run('check', path.join(project, 'dist/build')));
  assert.equal(verified.bundleHash, first.bundleHash);
  const again = success(await run('build'));
  assert.equal(again.bundleHash, first.bundleHash);
  const second = path.join(temp, 'second');
  fs.cpSync(project, second, {
    recursive: true,
    filter: (source) => !source.split(path.sep).includes('dist'),
  });
  assert.equal(
    success(await run('build', path.join(second, '.ashfoxworkspace'))).bundleHash,
    first.bundleHash,
    'cold build is independent of absolute path',
  );
  const catalog = verified.catalog;
  const allFiles = catalog.assets.flatMap(
    (a: { files: { path: string; sha256: string }[] }) => a.files,
  );
  const glb = allFiles.find((f: { path: string }) => f.path.endsWith('.glb'));
  const glbBytes = fs.readFileSync(path.join(first.bundlePath, glb.path));
  const report = await require('gltf-validator').validateBytes(new Uint8Array(glbBytes));
  assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues));
  const png = allFiles.find((f: { path: string }) => f.path.endsWith('.png'));
  const pngBytes = fs.readFileSync(path.join(first.bundlePath, png.path));
  assert.equal(pngBytes.readUInt32BE(16), 128);
  assert.equal(pngBytes.readUInt32BE(20), 128);
  const waves = allFiles.filter((f: { path: string }) => f.path.endsWith('.wav'));
  assert.equal(waves.length, 2);
  for (const wave of waves) {
    const bytes = fs.readFileSync(path.join(first.bundlePath, wave.path));
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
    assert.equal(bytes.readUInt16LE(22), 2);
    assert.equal(bytes.readUInt32LE(24), 48000);
    assert.equal(bytes.readUInt32LE(40), Math.floor(1.2 * 48000 + 0.5) * 4);
    let peak = 0;
    for (let i = 44; i < bytes.length; i += 2)
      peak = Math.max(peak, Math.abs(bytes.readInt16LE(i)));
    assert.ok(peak > 0 && peak < 32767);
  }
  assert.notEqual(waves[0].sha256, waves[1].sha256);
  for (const item of first.exports) assert.ok(fs.statSync(item.directory).isDirectory());
  const soundPath = path.join(project, 'assets/sounds/leaf_steps.ashfox'),
    original = fs.readFileSync(soundPath, 'utf8');
  fs.writeFileSync(
    soundPath,
    original.replace('seed = 361;', 'sample_rate = 44100hz; seed = 361;'),
  );
  assert.equal((await run('build')).code, 1);
  assert.deepEqual(fs.readFileSync(current), pointer);
  fs.writeFileSync(soundPath, original);
  const lock = path.join(project, 'dist/build/.writer');
  fs.mkdirSync(lock);
  assert.equal((await run('build')).code, 4);
  fs.rmdirSync(lock);
  // Regression: SIGINT exits 130 whatever the worker count. The single-worker build runs
  // in-thread and used to publish before its abort listener ran, exiting 0.
  for (const jobs of ['1', parallelJobs]) {
    const cancelled = await interrupt((child: import('node:child_process').ChildProcess) => {
      child.kill('SIGINT');
    }, jobs);
    assert.equal(cancelled.code, 130, `SIGINT with ASHFOX_JOBS=${jobs}`);
    assert.deepEqual(fs.readFileSync(current), pointer);
    assert.ok(!fs.existsSync(lock), 'cancel releases lock');
  }
  const stale = await interrupt(() => {
    fs.appendFileSync(soundPath, '\n// concurrent edit\n');
  });
  assert.equal(stale.code, 1);
  assert.deepEqual(fs.readFileSync(current), pointer);
  fs.writeFileSync(soundPath, original);
  const storageFailure = await interrupt((child: import('node:child_process').ChildProcess) => {
    fs.writeFileSync(
      path.join(project, 'dist/build', `.current-${child.pid}.json`),
      'injected incomplete pointer',
    );
  });
  assert.equal(storageFailure.code, 3);
  assert.deepEqual(fs.readFileSync(current), pointer);
  assert.ok(!fs.existsSync(lock), 'storage exception releases lock');
  const pngPath = path.join(first.bundlePath, png.path);
  fs.writeFileSync(pngPath, Buffer.from('corrupt'));
  assert.equal((await run('check', path.join(project, 'dist/build'))).code, 3);
  fs.writeFileSync(pngPath, pngBytes);
  const extra = path.join(first.bundlePath, 'unexpected.txt');
  fs.writeFileSync(extra, 'extra');
  assert.equal((await run('check', path.join(project, 'dist/build'))).code, 3);
  fs.unlinkSync(extra);
  const configBytes = fs.readFileSync(config);
  fs.writeFileSync(config, '{"format":"ashfox-workspace","version":1}');
  assert.equal((await run('check')).code, 2);
  fs.writeFileSync(config, configBytes);
  const ignored = JSON.parse(String(configBytes));
  ignored.ignore.push('assets/sounds/**');
  fs.writeFileSync(config, JSON.stringify(ignored));
  assert.equal((await run('check')).code, 2);
  fs.writeFileSync(config, configBytes);
  const ignoredTree = JSON.parse(String(configBytes));
  ignoredTree.ignore.push('assets/ignored/**');
  fs.writeFileSync(config, JSON.stringify(ignoredTree));
  fs.mkdirSync(path.join(project, 'assets/ignored'), { recursive: true });
  fs.symlinkSync(project, path.join(project, 'assets/ignored/loop'));
  success(await run('check'));
  fs.unlinkSync(path.join(project, 'assets/ignored/loop'));
  fs.rmdirSync(path.join(project, 'assets/ignored'));
  fs.writeFileSync(config, configBytes);
  const link = path.join(project, 'assets/linked.ashfox');
  fs.symlinkSync(soundPath, link);
  assert.equal((await run('check')).code, 1);
  fs.unlinkSync(link);
  const clean = path.join(temp, 'unowned');
  fs.cpSync(project, clean, {
    recursive: true,
    filter: (source) => !source.split(path.sep).includes('dist'),
  });
  fs.mkdirSync(path.join(clean, 'dist/sprites'), { recursive: true });
  fs.writeFileSync(path.join(clean, 'dist/sprites/user.txt'), 'preserve');
  assert.equal((await run('build', path.join(clean, '.ashfoxworkspace'))).code, 3);
  assert.equal(fs.readFileSync(path.join(clean, 'dist/sprites/user.txt'), 'utf8'), 'preserve');
  const packed = spawnSync(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', temp],
    { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8' },
  );
  assert.equal(packed.status, 0, packed.stderr);
  const filename = JSON.parse(String(packed.stdout))[0].filename,
    consumer = path.join(temp, 'consumer');
  fs.mkdirSync(consumer);
  const installed = spawnSync(
    'npm',
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', path.join(temp, filename)],
    { cwd: consumer, encoding: 'utf8' },
  );
  assert.equal(installed.status, 0, installed.stderr);
  const installedCli = path.join(consumer, 'node_modules/@ashfox/cli/dist/ashfox.cjs');
  assert.equal(success(await run('build', config, installedCli)).bundleHash, first.bundleHash);
  process.stdout.write(
    'CLI mixed assets, cold reproducibility, validator, failure/stale/cancel/lock, integrity and isolated npm installation passed\n',
  );
};
main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    process.stderr.write(String(error.stack) + '\n');
    process.exitCode = 1;
  });
