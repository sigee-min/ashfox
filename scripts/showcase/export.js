'use strict';
const fs = require('node:fs');
const path = require('node:path');
require('ts-node').register({
  transpileOnly: true,
  compilerOptions: { module: 'CommonJS', moduleResolution: 'Node' },
});
const engine = require('../../packages/engine-core/src');
const root = path.resolve(__dirname, '../..');

const CREATURES = Object.freeze([
  { entryName: 'griffin_boss', slug: 'griffin', deps: ['griffin_plumage'] },
  { entryName: 'red_fox', slug: 'fox', deps: ['fox_fur'] },
  { entryName: 'goblin_raider', slug: 'goblin', deps: ['shared_modules'] },
]);

const checked = (result) => {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result;
};

const isolateCreatureWorkspace = (workspace, specs) => {
  const wantedEntries = new Set(specs.map((spec) => spec.entryName));
  const wantedPkgs = new Set(['models', 'std', ...specs.flatMap((spec) => spec.deps)]);
  const nextPackages = [];
  const keepPaths = new Set();
  for (const pkg of workspace.manifest.packages) {
    if (!wantedPkgs.has(pkg.name)) continue;
    const entries =
      pkg.name === 'models'
        ? pkg.manifest.entries.filter((entry) => wantedEntries.has(entry.name))
        : [];
    const deps = pkg.manifest.dependencies.filter((dep) => wantedPkgs.has(dep.name));
    nextPackages.push({ ...pkg, manifest: { ...pkg.manifest, entries, dependencies: deps } });
    for (const item of [...entries, ...pkg.manifest.modules]) {
      keepPaths.add(pkg.root ? `${pkg.root}/${item.path}` : item.path);
    }
  }
  return checked(
    engine.applyWorkspaceChangeSet(workspace, {
      expectedWorkspaceHash: engine.computeWorkspaceHash(workspace),
      writes: [],
      deletes: workspace.files
        .filter((file) => !keepPaths.has(file.path))
        .map(({ path: filePath }) => ({ path: filePath })),
      manifest: { ...workspace.manifest, packages: nextPackages },
    }),
  ).workspace;
};

const exportCreature = async (workspace, spec, outputs) => {
  const isolated = isolateCreatureWorkspace(workspace, [spec]);
  outputs.set(
    `assets/workspaces/${spec.slug}.ashfoxworkspace`,
    Buffer.from(checked(engine.writeWorkspaceFile(isolated)).source),
  );
  const project = checked(
    engine.openAssetProject({
      workspace: isolated,
      entry: { packageName: 'models', entryName: spec.entryName },
      identity: {
        id: `showcase-${spec.slug}`,
        revision: 'showcase-0001',
        createdAt: '2026-09-08T00:00:00.000Z',
      },
    }),
  ).project;
  const textures = new Map(
    Object.values(project.document.textures).map((texture) => [
      texture.source.key,
      {
        bytes: engine.encodeCanonicalPng(engine.rasterizeTexture(project.document, texture)),
        contentType: 'image/png',
      },
    ]),
  );
  const bundle = await engine.exportProductionProjectResolved(
    project,
    { target: 'glb', modelPath: spec.slug },
    { resolveBlob: async (ref) => textures.get(ref.key) || null },
  );
  for (const file of bundle.files)
    outputs.set(
      `assets/exports/${spec.slug}/${file.path}`,
      Buffer.from(file.kind === 'binary' ? file.data : JSON.stringify(file.data, null, 2) + '\n'),
    );
  for (const texture of textures.values())
    outputs.set(`assets/exports/${spec.slug}/${spec.slug}-texture.png`, Buffer.from(texture.bytes));
};

const OWNED_DIRECTORIES = Object.freeze([
  'assets/workspaces',
  ...CREATURES.map((spec) => `assets/exports/${spec.slug}`),
]);

const listCommitted = () =>
  OWNED_DIRECTORIES.flatMap((directory) =>
    fs.existsSync(path.join(root, directory))
      ? fs.readdirSync(path.join(root, directory)).map((name) => `${directory}/${name}`)
      : [],
  );

/** Committed creature exports must equal what the current source and compiler emit. */
const staleExports = (outputs) => {
  const stale = [];
  for (const [file, bytes] of outputs) {
    const target = path.join(root, file);
    if (!fs.existsSync(target)) stale.push(`${file}: missing`);
    else if (!fs.readFileSync(target).equals(bytes)) stale.push(`${file}: differs`);
  }
  for (const file of listCommitted()) if (!outputs.has(file)) stale.push(`${file}: not emitted`);
  return stale;
};

const writeExports = (outputs) => {
  for (const directory of OWNED_DIRECTORIES) {
    if (directory !== 'assets/workspaces')
      fs.rmSync(path.join(root, directory), { recursive: true, force: true });
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  for (const [file, bytes] of outputs) fs.writeFileSync(path.join(root, file), bytes);
};

const main = async () => {
  const { readSnapshot, checkSnapshot } = require('@ashfox/asset-build');
  const compiled = checkSnapshot(readSnapshot(path.join(root, 'showcase/.ashfoxworkspace')));
  const fullWorkspace = compiled.products.find((product) => product.kind === 'model').workspace;
  const outputs = new Map();
  outputs.set(
    'assets/workspaces/shared-creatures.ashfoxworkspace',
    Buffer.from(
      checked(engine.writeWorkspaceFile(isolateCreatureWorkspace(fullWorkspace, CREATURES))).source,
    ),
  );
  for (const spec of CREATURES) await exportCreature(fullWorkspace, spec, outputs);
  if (process.argv.includes('--check')) {
    const stale = staleExports(outputs);
    if (stale.length > 0) {
      console.error('showcase exports are stale; run node scripts/showcase/export.js');
      for (const line of stale) console.error(`- ${line}`);
      process.exitCode = 1;
      return;
    }
    console.log(`showcase exports current: ${outputs.size} files`);
    return;
  }
  writeExports(outputs);
  for (const spec of CREATURES)
    console.log(`${spec.slug} (${spec.entryName}): workspace, GLB, texture, lineage`);
};

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
