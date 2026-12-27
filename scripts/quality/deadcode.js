'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { collectDirectoryFiles, collectTypeScriptFiles, readJson } = require('../shared');
const {
  analyzeProgram,
  analyzeProgramUnusedExports,
  isTestPath,
  normalizePath,
  publicExportGraphFromProgram,
  transitiveUnreachableFromProgram,
} = require('./deadcodeAst');
const {
  flattenStrings,
  orphanDeclarationFiles,
  scriptAndSiteFindings,
  wildcardPattern,
} = require('./deadcodeScope');
const { createWorkspaceContext, getProgram } = require('./workspaceContext');

const repoRoot = path.resolve(__dirname, '..', '..');

const unreachableModules = ({ root, entries, options = {} }) => {
  const files = collectTypeScriptFiles(root);
  const program = getProgram({
    root,
    fileNames: files,
    options: {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      allowJs: true,
      ...(Object.keys(options).length === 0 ? { noLib: true } : {}),
      ...options,
    },
  });
  return transitiveUnreachableFromProgram({
    program,
    entryFiles: new Set(entries.map(normalizePath)),
    scripts: [],
    baseRoot: root,
  }).map((rel) => normalizePath(path.join(root, rel)));
};

const packageExportEntries = (packageRoot) => {
  const manifest = readJson(path.join(packageRoot, 'package.json'));
  const targets = flattenStrings(manifest.exports);
  const packageFiles = collectDirectoryFiles(packageRoot, { ignoredDirs: [] }).map(
    (entry) => entry.fullPath,
  );
  const entries = new Set();
  for (const target of targets) {
    const normalized = normalizePath(target);
    if (!normalized.includes('*')) {
      const file = path.resolve(packageRoot, normalized);
      if (!fs.existsSync(file)) throw new Error(`package export target does not exist: ${target}`);
      entries.add(normalizePath(path.relative(repoRoot, file)));
      continue;
    }
    const pattern = wildcardPattern(normalized, '.+');
    const matches = packageFiles.filter((file) =>
      pattern.test(normalizePath(path.relative(packageRoot, file))),
    );
    if (matches.length === 0) throw new Error(`package export pattern has no targets: ${target}`);
    for (const file of matches) entries.add(normalizePath(path.relative(repoRoot, file)));
  }
  return entries;
};

const packageManifestEntries = (packageRoot) => {
  const manifest = readJson(path.join(packageRoot, 'package.json'));
  const entries = manifest.exports !== undefined ? packageExportEntries(packageRoot) : new Set();
  for (const candidate of [...flattenStrings(manifest.main), ...flattenStrings(manifest.bin)]) {
    const abs = path.resolve(packageRoot, normalizePath(candidate));
    if (/\.[cm]?[jt]sx?$/.test(abs) && fs.existsSync(abs)) {
      entries.add(normalizePath(path.relative(repoRoot, abs)));
    }
  }
  return entries;
};

const threeSdkEntryFiles = (root) =>
  [
    'packages/library/sdk/three/adapters/v185/index.ts',
    'packages/library/sdk/three/examples/session.ts',
    'packages/library/sdk/three/examples/gameplay/view/index.ts',
    'packages/library/sdk/three/examples/gameplay/navigation/index.ts',
    'packages/library/sdk/three/examples/gameplay/combat/index.ts',
    'packages/library/sdk/three/examples/gameplay/delta.ts',
    'packages/library/sdk/three/examples/gameplay/mount/index.ts',
    'packages/library/sdk/three/core/runtime.ts',
    'packages/library/sdk/three/core/types.ts',
    'packages/library/sdk/three/core/worldTypes.ts',
    'packages/library/sdk/three/core/spriteTypes.ts',
  ].filter((rel) => fs.existsSync(path.join(root, rel)));

const publicExportGraph = (config, entryFiles, baseRoot = repoRoot) => {
  const program = getProgram({
    root: baseRoot,
    fileNames: config.fileNames,
    options: config.options,
  });
  return publicExportGraphFromProgram(program, program.getTypeChecker(), entryFiles, baseRoot);
};

const repositoryScripts = (root = repoRoot, ctx = null) => {
  const run = spawnSync('git', ['ls-files', '-z', '--', '*.js', '*.mjs', '*.cjs'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (run.status !== 0) throw new Error('deadcode gate failed to list repository scripts');
  const read = ctx ? (file) => ctx.readSource(file) : (file) => fs.readFileSync(file, 'utf8');
  return run.stdout
    .split('\0')
    .filter((file) => file && !isTestPath(file))
    .map((file) => path.join(root, file))
    .filter((file) => fs.existsSync(file))
    .map(read);
};

const checkedSourcePrefixes = Object.freeze([
  'apps/cli/src/',
  'packages/asset-build/src/',
  'packages/audio-core/src/',
  'packages/render-core/src/',
  'packages/engine-core/src/',
  'packages/internal-contracts/src/',
  'packages/library/sdk/three/',
]);

const isCheckedSource = (file) => checkedSourcePrefixes.some((prefix) => file.startsWith(prefix));

const main = async () => {
  const ctx = createWorkspaceContext(repoRoot);
  const program = ctx.deadcodeProgram('scripts/config/tsconfig.deadcode.json');
  const scripts = repositoryScripts(repoRoot, ctx);
  const entryFiles = new Set([
    ...ctx
      .workspacePackageRoots()
      .flatMap((packageRoot) => [...packageManifestEntries(packageRoot)]),
    'apps/cli/src/main.ts',
    ...threeSdkEntryFiles(repoRoot),
  ]);
  const { unusedExports, unreachable: unreachableTs } = analyzeProgram({
    program,
    entryFiles,
    scripts,
    baseRoot: repoRoot,
    scopePrefixes: checkedSourcePrefixes,
  });
  const findings = unusedExports.filter((entry) => isCheckedSource(entry.file));
  const jsFindings = scriptAndSiteFindings({ repoRoot, entryFiles, ctx });
  const orphanDts = orphanDeclarationFiles({ repoRoot, ctx });
  const allUnreachable = [...unreachableTs, ...jsFindings.unreachable];
  for (const file of allUnreachable) {
    console.error(`deadcode: module is transitively unreachable: ${file}`);
  }
  for (const file of orphanDts) {
    console.error(
      `deadcode: orphan .d.ts file has no runtime module or package types entry: ${file}`,
    );
  }
  for (const entry of jsFindings.unusedExports) {
    console.error(`deadcode: unused script/site export: ${entry.file} - ${entry.symbol}`);
  }
  for (const [kind, title] of [
    ['unused', 'unused internal exports'],
    ['module-local', 'exports used only in their own module'],
    ['test-only', 'exports used only by tests'],
  ]) {
    const group = findings.filter((finding) => finding.kind === kind);
    if (group.length === 0) continue;
    console.error(`ashfox deadcode gate failed (${title}):`);
    for (const finding of group) console.error(`- ${finding.source}`);
  }
  if (
    allUnreachable.length > 0 ||
    orphanDts.length > 0 ||
    jsFindings.unusedExports.length > 0 ||
    findings.length > 0
  ) {
    process.exitCode = 1;
    return;
  }
  console.log('ashfox deadcode gate ok');
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  analyzeProgramUnusedExports: (opts) =>
    analyzeProgramUnusedExports({ baseRoot: repoRoot, ...opts }),
  repositoryScripts,
  orphanDeclarationFiles,
  packageExportEntries,
  publicExportGraph,
  scriptAndSiteFindings,
  unreachableModules,
};
