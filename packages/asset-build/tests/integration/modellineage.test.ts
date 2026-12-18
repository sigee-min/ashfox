import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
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
  type AuthoredAssetWorkspace,
} from '@ashfox/engine-core';
import { compileDirectoryWorkspace } from '../../../../packages/engine-core/tests/support/camera';
import { readCachedBuildEntry } from '../../src/node/bundleCache';
import { toTargetSpecs } from '../../src/node/entryBuild';
import { entrySelectorKey } from '../../src/node/planLayout';
import { createDiskCache, type DiskCacheContext } from '../../src/node/diskCache';
import { planWorkspaceExecution } from '../../src/node/entryPlan';
import { BEDROCK_ACTOR_SOURCE } from './support/actor';
import {
  exportSpec,
  pkgSpec,
  showcaseSource,
  withTempDir,
  workspaceConfig,
  writeFiles,
  writeWorkspace,
} from './support/workspace';

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const expectedWorkspaceHash = (workspace: AuthoredAssetWorkspace) =>
  'sha256:' + sha256(canonicalJsonString(workspace));

const MODELS = [
  { name: 'bedrock_actor', module: 'pedestal', parameter: '#141820', color: '#755033' },
  { name: 'tideline_heron', module: 'plumes', parameter: '#24364b', color: '#707880' },
] as const;

const fixture = (dir: string): string => {
  const files: Record<string, string> = {};
  for (const { name, module, parameter, color } of MODELS) {
    const source =
      name === 'bedrock_actor' ? BEDROCK_ACTOR_SOURCE : showcaseSource(`models/${name}.ashfox`);
    assert.ok(source.includes(parameter));
    files[`assets/models/${name}.ashfox`] = source
      .replace(`model ${name} {`, `model ${name} {\n  import "shared/${module}" as local;`)
      .replace(parameter, 'local.LineageParams.tint');
    files[`assets/module/shared/${module}.ashfox`] =
      `ashfox 1\nmodule ${module} { export design LineageParams { tint: color = ${color}; } }\n`;
  }
  return writeWorkspace(
    dir,
    workspaceConfig(
      'model_lineage',
      [
        pkgSpec(
          'shared',
          'assets/module/shared',
          [],
          MODELS.map(({ module }) => ({ subpath: `./${module}`, path: `${module}.ashfox` })),
        ),
        pkgSpec(
          'models',
          'assets/models',
          MODELS.map((m) => m.name),
          [],
          ['shared'],
        ),
      ],
      { exports: MODELS.map(({ name }) => exportSpec(name, 'models', name, 'glb')) },
    ),
    files,
  );
};

type DirectoryIdentity = ReturnType<typeof computeDirectoryBuildIdentity>;

const canonicalWorkspace = (snapshot: Snapshot) => {
  const compiled = compileDirectoryWorkspace(snapshot.configuration, snapshot.files);
  assert.ok(compiled.ok, compiled.ok ? undefined : JSON.stringify(compiled.diagnostics));
  assert.equal(compiled.products.length, MODELS.length);
  const workspaces = compiled.products.map((product) => {
    assert.equal(product.kind, 'model');
    return product.workspace;
  });
  assert.equal(expectedWorkspaceHash(workspaces[0]!), expectedWorkspaceHash(workspaces[1]!));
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
  for (const files of [snapshot.files, [...snapshot.files].reverse()]) {
    const paths = files.map((file) => file.path);
    const plan = planWorkspaceExecution({ ...snapshot, files }, cache);
    assert.deepEqual({ sourceHash: plan.sourceHash, buildKey: plan.buildKey }, expected);
    assert.equal(plan.files, files);
    assert.deepEqual(
      files.map((file) => file.path),
      paths,
    );
  }
  assert.deepEqual(
    canonicalWorkspace({ ...snapshot, files: [...snapshot.files].reverse() }).identity,
    expected,
  );
};

const assertReceiptAndLineage = (
  bundle: CompiledBundle,
  { workspace, identity }: ReturnType<typeof canonicalWorkspace>,
): void => {
  const expected = expectedWorkspaceHash(workspace);
  const lineage = bundle.artifacts.filter((a) => a.path.endsWith('/ashfox-lineage.json'));
  assert.equal(lineage.length, MODELS.length);
  for (const artifact of lineage) {
    assert.equal(
      JSON.parse(Buffer.from(artifact.bytes).toString('utf8')).workspaceHash,
      expected,
      artifact.path,
    );
  }
  assert.equal(bundle.receipt.sourceHash, identity.sourceHash);
  const requestJson = canonicalJsonString(
    { buildKey: identity.buildKey, toolchain: bundle.receipt.toolchain },
    { wireJson: true },
  );
  assert.equal(bundle.receipt.requestKey, sha256(requestJson + '\n'));
  assert.deepEqual(
    bundle.receipt.files,
    bundle.artifacts.map((a) => ({
      path: a.path,
      sha256: sha256(a.bytes),
      byteLength: a.bytes.length,
    })),
  );
};

const assertBuildParity = async (
  snapshot: Snapshot,
  canonical: ReturnType<typeof canonicalWorkspace>,
): Promise<void> => {
  const cold = await compileNodeBundle(snapshot, 'model-lineage-test', undefined, {
    noCache: true,
  });
  assertReceiptAndLineage(cold, canonical);
  const warm = await compileNodeBundle(
    { ...snapshot, files: [...snapshot.files].reverse() },
    'model-lineage-test',
  );
  assert.equal(warm.bundleHash, cold.bundleHash);
  assert.deepEqual(warm.receipt, cold.receipt);
  assert.deepEqual(
    warm.artifacts.map((a) => a.path),
    cold.artifacts.map((a) => a.path),
  );
  for (const [i, artifact] of warm.artifacts.entries()) {
    assert.equal(Buffer.compare(artifact.bytes, cold.artifacts[i]!.bytes), 0, artifact.path);
  }
  process.stdout.write(
    `Directory identity: ${canonical.identity.sourceHash} ${canonical.identity.buildKey} ${cold.bundleHash}\n`,
  );
};

const main = (): Promise<void> =>
  withTempDir('ashfox-model-lineage-', async (dir) => {
    const config = fixture(dir);
    const snapshot = readSnapshot(config);
    const missingDependency = snapshot.configuration.replace('"name":"shared"', '"name":"renamed"');
    assert.notEqual(missingDependency, snapshot.configuration);
    assert.throws(
      () =>
        planWorkspaceExecution(
          { ...snapshot, configuration: missingDependency },
          { enabled: false, directory: dir, fingerprint: 'invalid' },
        ),
      /Missing dependency shared/,
    );
    const canonical = canonicalWorkspace(snapshot);
    const cache: DiskCacheContext = {
      enabled: true,
      directory: path.join(dir, '.identity-cache'),
      fingerprint: 'directory-identity-test',
    };
    assertPlanIdentity(snapshot, canonical.identity, cache);
    await assertBuildParity(snapshot, canonical);

    const pretty = JSON.stringify(JSON.parse(snapshot.configuration), null, 2);
    fs.writeFileSync(snapshot.input, pretty);
    assertPlanIdentity(readSnapshot(snapshot.input), canonical.identity, cache);
    fs.writeFileSync(snapshot.input, pretty.replace('model_lineage', 'model_lineage_renamed'));
    const renamed = canonicalWorkspace(readSnapshot(snapshot.input));
    assert.notEqual(renamed.identity.sourceHash, canonical.identity.sourceHash);
    assert.notEqual(renamed.identity.buildKey, canonical.identity.buildKey);
    fs.writeFileSync(snapshot.input, snapshot.configuration);

    // Edit one module in the split shared package and retain the unrelated entry cache.
    const modPath = 'assets/module/shared/pedestal.ashfox';
    const editedSource = fs
      .readFileSync(path.join(dir, modPath), 'utf8')
      .replace('tint: color = #755033;', 'tint: color = #815733;');
    writeFiles(dir, { [modPath]: editedSource });
    const edited = readSnapshot(config);
    const editedCanonical = canonicalWorkspace(edited);
    assert.notEqual(
      expectedWorkspaceHash(editedCanonical.workspace),
      expectedWorkspaceHash(canonical.workspace),
    );
    assert.notEqual(editedCanonical.identity.sourceHash, canonical.identity.sourceHash);
    assert.notEqual(editedCanonical.identity.buildKey, canonical.identity.buildKey);
    assertPlanIdentity(edited, editedCanonical.identity, cache);
    const disk = createDiskCache(edited.root, 'model-lineage-test');
    const plan = planWorkspaceExecution(edited, disk);
    const targets = toTargetSpecs(plan);
    assert.equal(plan.entries.length, 2);
    for (const item of plan.entries) {
      const cached = readCachedBuildEntry(item, targets.get(entrySelectorKey(item.entry))!, disk);
      assert.equal(
        cached !== null,
        item.entry.entryName === 'tideline_heron',
        item.entry.entryName,
      );
    }
    await assertBuildParity(edited, editedCanonical);

    // A missing declared module must not become a cached lineage result.
    const broken = { ...edited, files: edited.files.filter((file) => file.path !== modPath) };
    assert.throws(() => planWorkspaceExecution(broken, cache), { code: 'source.missing' });
    await assert.rejects(() => compileNodeBundle(broken, 'model-lineage-test'), {
      code: 'source.missing',
    });
    assertReceiptAndLineage(await compileNodeBundle(edited, 'model-lineage-test'), editedCanonical);
  });

main().catch((error) => {
  process.stderr.write(String(error instanceof Error ? error.stack : error) + '\n');
  process.exitCode = 1;
});
