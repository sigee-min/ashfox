import { BEDROCK_ACTOR_SOURCE } from './support/actor';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compileNodeBundle,
  readSnapshot,
  type CompiledBundle,
  type Snapshot,
} from '@ashfox/asset-build';
import {
  canonicalJsonString,
  computeDirectoryBuildIdentity,
  computeWorkspaceHash,
  projectLocalWorkspaceLock,
  readWorkspaceLock,
  type AuthoredAssetWorkspace,
} from '@ashfox/engine-core';
import { compileDirectoryWorkspace } from '../../../../packages/engine-core/tests/support/camera';
import type { DiskCacheContext } from '../../../../packages/asset-build/src/node/diskCache';
import { planWorkspaceExecution } from '../../../../packages/asset-build/src/node/entryPlan';

const ROOT = path.resolve(__dirname, '../../../..');
const MODELS = [
  {
    name: 'bedrock_actor',
    module: 'pedestal',
    parameter: '#141820',
    color: '#755033',
  },
  {
    name: 'tideline_heron',
    module: 'plumes',
    parameter: '#24364b',
    color: '#707880',
  },
] as const;

const writeFile = (dir: string, relative: string, source: string): void => {
  const destination = path.join(dir, relative);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, source);
};

const fixture = (dir: string): string => {
  for (const { name, module, parameter, color } of MODELS) {
    const source =
      name === 'bedrock_actor'
        ? BEDROCK_ACTOR_SOURCE
        : fs.readFileSync(path.join(ROOT, `docs/showcase/assets/models/${name}.ashfox`), 'utf8');
    assert.ok(source.includes(parameter));
    writeFile(
      dir,
      `assets/models/${name}.ashfox`,
      source
        .replace(`model ${name} {`, `model ${name} {\n  import "shared/${module}" as local;`)
        .replace(parameter, 'local.LineageParams.tint'),
    );
    writeFile(
      dir,
      `assets/module/shared/${module}.ashfox`,
      `ashfox 1\nmodule ${module} { export design LineageParams { tint: color = ${color}; } }\n`,
    );
  }
  const configuration = {
    format: 'ashfox-workspace',
    version: 1,
    name: 'model_lineage',
    packages: [
      {
        name: 'shared',
        root: 'assets/module/shared',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [],
          modules: MODELS.map(({ module }) => ({
            subpath: `./${module}`,
            path: `${module}.ashfox`,
          })),
          dependencies: [],
        },
      },
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: MODELS.map(({ name }) => ({ name, path: `${name}.ashfox` })),
          modules: [],
          dependencies: [{ name: 'shared' }],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: MODELS.map(({ name }) => ({
      name,
      entry: { packageName: 'models', entryName: name },
      format: 'glb',
      directory: `dist/${name}`,
    })),
  };
  writeFile(dir, '.ashfoxworkspace', JSON.stringify(configuration));
  return path.join(dir, '.ashfoxworkspace');
};

type DirectoryIdentity = ReturnType<typeof computeDirectoryBuildIdentity>;

const canonicalWorkspace = (snapshot: Snapshot) => {
  const compiled = compileDirectoryWorkspace(snapshot.configuration, snapshot.files);
  assert.ok(compiled.ok, compiled.ok ? undefined : JSON.stringify(compiled.diagnostics));
  assert.equal(compiled.products.length, MODELS.length);
  const workspaces = compiled.products.map((product) => {
    assert.ok(product.kind === 'model');
    return product.workspace;
  });
  assert.equal(computeWorkspaceHash(workspaces[0]!), computeWorkspaceHash(workspaces[1]!));
  return {
    workspace: workspaces[0]!,
    identity: { sourceHash: compiled.sourceHash, buildKey: compiled.buildKey },
  };
};

const assertPlanIdentity = (
  snapshot: Snapshot,
  expected: DirectoryIdentity,
  cache: DiskCacheContext,
): void => {
  const orderings = [
    snapshot.files,
    [...snapshot.files].reverse(),
    [...snapshot.files.slice(1), snapshot.files[0]!],
  ];
  for (const files of orderings) {
    const paths = files.map((file) => file.path);
    for (const enabled of [false, true]) {
      const plan = planWorkspaceExecution({ ...snapshot, files }, { ...cache, enabled });
      assert.deepEqual({ sourceHash: plan.sourceHash, buildKey: plan.buildKey }, expected);
      assert.equal(plan.files, files);
      assert.deepEqual(
        files.map((file) => file.path),
        paths,
      );
    }
  }
  const reordered = canonicalWorkspace({ ...snapshot, files: orderings[1]! });
  assert.deepEqual(reordered.identity, expected);
};

const assertReceiptIdentity = (bundle: CompiledBundle, identity: DirectoryIdentity): void => {
  assert.equal(bundle.receipt.sourceHash, identity.sourceHash);
  const requestJson = canonicalJsonString(
    { buildKey: identity.buildKey, toolchain: bundle.receipt.toolchain },
    { wireJson: true },
  );
  assert.equal(
    bundle.receipt.requestKey,
    createHash('sha256')
      .update(requestJson + '\n')
      .digest('hex'),
  );
  assert.equal(bundle.receipt.files.length, bundle.artifacts.length);
  for (const [index, artifact] of bundle.artifacts.entries()) {
    assert.deepEqual(bundle.receipt.files[index], {
      path: artifact.path,
      sha256: createHash('sha256').update(artifact.bytes).digest('hex'),
      byteLength: artifact.bytes.length,
    });
  }
};

const assertBundleParity = (actual: CompiledBundle, expected: CompiledBundle): void => {
  assert.equal(actual.bundleHash, expected.bundleHash);
  assert.deepEqual(actual.receipt, expected.receipt);
  assert.deepEqual(
    actual.artifacts.map((artifact) => artifact.path),
    expected.artifacts.map((artifact) => artifact.path),
  );
  for (const [index, artifact] of actual.artifacts.entries()) {
    assert.equal(
      Buffer.compare(artifact.bytes, expected.artifacts[index]!.bytes),
      0,
      artifact.path,
    );
  }
};

const interfacesFor = (workspace: AuthoredAssetWorkspace) =>
  new Map(workspace.lock.packages.map((pkg) => [pkg.name, pkg.interfaceHash]));

const assertProjection = (workspace: AuthoredAssetWorkspace): void => {
  const { manifest, files, lock } = workspace;
  const interfaces = interfacesFor(workspace);
  const filesByPath = new Map([...files].reverse().map((file) => [file.path, file]));
  const projected = projectLocalWorkspaceLock(manifest, filesByPath, interfaces);
  assert.ok(projected.ok);
  const read = readWorkspaceLock(projected.value);
  assert.ok(read.ok);
  assert.deepEqual(read.value, lock);
  assert.equal(
    computeWorkspaceHash({ manifest, files, lock: projected.value }),
    computeWorkspaceHash(workspace),
  );

  const models = lock.packages.find((pkg) => pkg.name === 'models')!;
  const shared = lock.packages.find((pkg) => pkg.name === 'shared')!;
  assert.equal(shared.manifest.modules.length, 2);
  assert.deepEqual(models.dependencies, [
    {
      name: shared.name,
      contentHash: shared.contentHash,
      interfaceHash: shared.interfaceHash,
    },
  ]);

  const missingTarget = projectLocalWorkspaceLock(
    { ...manifest, packages: manifest.packages.filter((pkg) => pkg.name !== 'shared') },
    filesByPath,
    interfaces,
  );
  assert.ok(!missingTarget.ok);
  assert.equal(missingTarget.diagnostics[0]?.code, 'workspace.lock.dependency_missing');
  assert.equal(missingTarget.diagnostics[0]?.source?.packageName, 'models');

  interfaces.delete('shared');
  const missingInterface = projectLocalWorkspaceLock(manifest, filesByPath, interfaces);
  assert.ok(!missingInterface.ok);
  assert.equal(missingInterface.diagnostics[0]?.code, 'workspace.lock.interface_missing');
  assert.equal(missingInterface.diagnostics[0]?.source?.packageName, 'shared');

  const missingPath = 'assets/module/shared/pedestal.ashfox';
  filesByPath.delete(missingPath);
  const missingSource = projectLocalWorkspaceLock(manifest, filesByPath, interfacesFor(workspace));
  assert.ok(!missingSource.ok);
  assert.equal(missingSource.diagnostics[0]?.code, 'workspace.file.missing');
  assert.equal(missingSource.diagnostics[0]?.source?.path, missingPath);
};

const assertLineage = (bundle: CompiledBundle, workspace: AuthoredAssetWorkspace): void => {
  const expected = computeWorkspaceHash(workspace);
  const lineage = bundle.artifacts.filter((artifact) =>
    artifact.path.endsWith('/ashfox-lineage.json'),
  );
  assert.equal(lineage.length, MODELS.length);
  for (const artifact of lineage) {
    assert.equal(
      JSON.parse(Buffer.from(artifact.bytes).toString('utf8')).workspaceHash,
      expected,
      artifact.path,
    );
  }
};

const assertBuildIdentityAndLineage = async (
  snapshot: Snapshot,
  canonical: ReturnType<typeof canonicalWorkspace>,
): Promise<void> => {
  const { workspace, identity } = canonical;
  const build = (input: Snapshot, noCache = false) =>
    compileNodeBundle(input, 'model-lineage-test', undefined, { noCache });
  const cold = await build(snapshot, true);
  assertLineage(cold, workspace);
  assertReceiptIdentity(cold, identity);
  const reordered = { ...snapshot, files: [...snapshot.files].reverse() };
  assertBundleParity(await build(reordered, true), cold);
  assertBundleParity(await build(snapshot), cold);
  assertBundleParity(await build(reordered), cold);
  process.stdout.write(
    `Directory identity: ${identity.sourceHash} ${identity.buildKey} ${cold.bundleHash}\n`,
  );
};

const assertConfigurationIdentity = (
  snapshot: Snapshot,
  identity: DirectoryIdentity,
  cache: DiskCacheContext,
): void => {
  // The serialized configuration is part of the cache key, but its formatting
  // is not part of the canonical directory identity.
  const pretty = JSON.stringify(JSON.parse(snapshot.configuration), null, 2);
  fs.writeFileSync(snapshot.input, pretty);
  assertPlanIdentity(readSnapshot(snapshot.input), identity, cache);
  fs.writeFileSync(snapshot.input, pretty.replace('model_lineage', 'model_lineage_renamed'));
  const renamed = readSnapshot(snapshot.input);
  const renamedCanonical = canonicalWorkspace(renamed);
  assert.notEqual(renamedCanonical.identity.sourceHash, identity.sourceHash);
  assert.notEqual(renamedCanonical.identity.buildKey, identity.buildKey);
  assertPlanIdentity(renamed, renamedCanonical.identity, cache);
  fs.writeFileSync(snapshot.input, snapshot.configuration);
};

const main = async (): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-model-lineage-'));
  try {
    const config = fixture(dir);
    const snapshot = readSnapshot(config);
    const canonical = canonicalWorkspace(snapshot);
    const cache: DiskCacheContext = {
      enabled: true,
      directory: path.join(dir, '.identity-cache'),
      fingerprint: 'directory-identity-test',
    };
    assertProjection(canonical.workspace);
    assertPlanIdentity(snapshot, canonical.identity, cache);
    await assertBuildIdentityAndLineage(snapshot, canonical);
    assertConfigurationIdentity(snapshot, canonical.identity, cache);

    // Edit one module in the split shared package to change its ABI and dependency pin.
    const modPath = 'assets/module/shared/pedestal.ashfox';
    const original = fs.readFileSync(path.join(dir, modPath), 'utf8');
    const editedSource = original.replace('tint: color = #755033;', 'tint: color = #815733;');
    assert.notEqual(editedSource, original);
    writeFile(dir, modPath, editedSource);
    const edited = readSnapshot(config);
    const editedCanonical = canonicalWorkspace(edited);
    assert.notEqual(
      interfacesFor(editedCanonical.workspace).get('shared'),
      interfacesFor(canonical.workspace).get('shared'),
    );
    assert.notEqual(
      computeWorkspaceHash(editedCanonical.workspace),
      computeWorkspaceHash(canonical.workspace),
    );
    assert.notEqual(editedCanonical.identity.sourceHash, canonical.identity.sourceHash);
    assert.notEqual(editedCanonical.identity.buildKey, canonical.identity.buildKey);
    assertProjection(editedCanonical.workspace);
    assertPlanIdentity(edited, editedCanonical.identity, cache);
    await assertBuildIdentityAndLineage(edited, editedCanonical);

    // A missing declared module must not become a cached lineage result.
    const broken = { ...edited, files: edited.files.filter((file) => file.path !== modPath) };
    assert.throws(() => planWorkspaceExecution(broken, cache), { code: 'source.missing' });
    assert.equal(compileDirectoryWorkspace(broken.configuration, broken.files).ok, false);
    await assert.rejects(() => compileNodeBundle(broken, 'model-lineage-test'), {
      code: 'source.missing',
    });
    assertPlanIdentity(edited, editedCanonical.identity, cache);
    const restored = await compileNodeBundle(edited, 'model-lineage-test');
    assertLineage(restored, editedCanonical.workspace);
    assertReceiptIdentity(restored, editedCanonical.identity);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

main().catch((error) => {
  process.stderr.write(String(error instanceof Error ? error.stack : error) + '\n');
  process.exitCode = 1;
});
