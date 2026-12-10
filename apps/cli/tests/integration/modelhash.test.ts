import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileNodeBundle, readSnapshot, type CompiledBundle } from '@ashfox/asset-build';
import {
  compileDirectoryWorkspace,
  computeWorkspaceHash,
  projectLocalWorkspaceLock,
  readWorkspaceLock,
  type AuthoredAssetWorkspace,
} from '@ashfox/engine-core';

const ROOT = path.resolve(__dirname, '../../../..');
const MODELS = [
  {
    name: 'farm_crate',
    module: 'yard_farm',
    parameter: 'prop.YardFarmParams.stave_base',
    color: '#755033',
  },
  {
    name: 'street_bollard',
    module: 'modern_urban',
    parameter: 'prop.ModernUrbanParams.steel_base',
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
    const source = fs.readFileSync(
      path.join(ROOT, `showcase/assets/models/${name}.ashfox`),
      'utf8',
    );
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
    version: 2,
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

const canonicalWorkspace = (snapshot: ReturnType<typeof readSnapshot>): AuthoredAssetWorkspace => {
  const compiled = compileDirectoryWorkspace(snapshot.configuration, snapshot.files);
  assert.ok(compiled.ok, compiled.ok ? undefined : JSON.stringify(compiled.diagnostics));
  assert.equal(compiled.products.length, MODELS.length);
  const workspaces = compiled.products.map((product) => {
    assert.ok(product.kind === 'model');
    return product.workspace;
  });
  assert.equal(computeWorkspaceHash(workspaces[0]!), computeWorkspaceHash(workspaces[1]!));
  return workspaces[0]!;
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

  const missingPath = 'assets/module/shared/yard_farm.ashfox';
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

const main = async (): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-model-lineage-'));
  try {
    const config = fixture(dir);
    const snapshot = readSnapshot(config);
    const canonical = canonicalWorkspace(snapshot);
    assertProjection(canonical);
    const build = (input: typeof snapshot, noCache = false) =>
      compileNodeBundle(input, 'model-lineage-test', undefined, { noCache });
    const cold = await build(snapshot, true);
    assertLineage(cold, canonical);
    const populated = await build(snapshot);
    assertLineage(populated, canonical);
    const warm = await build({ ...snapshot, files: [...snapshot.files].reverse() });
    assertLineage(warm, canonical);
    assert.equal(warm.bundleHash, cold.bundleHash);

    // Edit one module in the split shared package to change its ABI and dependency pin.
    const modPath = 'assets/module/shared/yard_farm.ashfox';
    const original = fs.readFileSync(path.join(dir, modPath), 'utf8');
    const editedSource = original.replace('tint: color = #755033;', 'tint: color = #815733;');
    assert.notEqual(editedSource, original);
    writeFile(dir, modPath, editedSource);
    const edited = readSnapshot(config);
    const editedCanonical = canonicalWorkspace(edited);
    assert.notEqual(
      interfacesFor(editedCanonical).get('shared'),
      interfacesFor(canonical).get('shared'),
    );
    assert.notEqual(computeWorkspaceHash(editedCanonical), computeWorkspaceHash(canonical));
    assertProjection(editedCanonical);
    const editedCold = await build(edited, true);
    assertLineage(editedCold, editedCanonical);
    assertLineage(await build(edited), editedCanonical);
    const editedWarm = await build(edited);
    assertLineage(editedWarm, editedCanonical);
    assert.equal(editedWarm.bundleHash, editedCold.bundleHash);

    // A missing declared module must not become a cached lineage result.
    const broken = { ...edited, files: edited.files.filter((file) => file.path !== modPath) };
    await assert.rejects(() => build(broken), { code: 'source.missing' });
    assertLineage(await build(edited), editedCanonical);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

main().catch((error) => {
  process.stderr.write(String(error instanceof Error ? error.stack : error) + '\n');
  process.exitCode = 1;
});
