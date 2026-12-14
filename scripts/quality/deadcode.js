'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { collectDirectoryFiles, collectTypeScriptFiles } = require('../shared');
const {
  analyzeProgramUnusedExports,
  buildScriptIndex,
  exportKey,
  isDeclarationFile,
  normalizePath,
  publicExportGraphFromProgram,
  scriptConsumes,
  transitiveUnreachableFromProgram,
} = require('./deadcodeAst');
const { orphanDeclarationFiles, scriptAndSiteFindings } = require('./deadcodeScope');

const repoRoot = path.resolve(__dirname, '..', '..');

const unreachableModules = ({ root, entries, options = {} }) => {
  const files = collectTypeScriptFiles(root);
  const program = ts.createProgram(files, {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    ...(Object.keys(options).length === 0 ? { noLib: true } : {}),
    ...options,
  });
  const entrySet = new Set(entries.map(normalizePath));
  return transitiveUnreachableFromProgram({
    program,
    entryFiles: entrySet,
    scripts: [],
    baseRoot: root,
  }).map((rel) => normalizePath(path.join(root, rel)));
};

const exportTargets = (value) => {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  return Object.values(value).flatMap(exportTargets);
};

const targetPattern = (target) =>
  new RegExp('^' + target.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.+') + '$');

const packageExportEntries = (packageRoot) => {
  const manifestPath = path.join(packageRoot, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const targets = exportTargets(manifest.exports);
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
    const pattern = targetPattern(normalized);
    const matches = packageFiles.filter((file) =>
      pattern.test(normalizePath(path.relative(packageRoot, file))),
    );
    if (matches.length === 0) throw new Error(`package export pattern has no targets: ${target}`);
    for (const file of matches) entries.add(normalizePath(path.relative(repoRoot, file)));
  }
  return entries;
};

const packageManifestEntries = (packageRoot) => {
  const manifestPath = path.join(packageRoot, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entries = manifest.exports !== undefined ? packageExportEntries(packageRoot) : new Set();
  for (const candidate of [...exportTargets(manifest.main), ...exportTargets(manifest.bin)]) {
    const abs = path.resolve(packageRoot, normalizePath(candidate));
    if (/\.[cm]?[jt]sx?$/.test(abs) && fs.existsSync(abs)) {
      entries.add(normalizePath(path.relative(repoRoot, abs)));
    }
  }
  return entries;
};

const workspacePackageRoots = (root) => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  return manifest.workspaces
    .map((workspace) => path.join(root, workspace))
    .filter((workspace) => fs.existsSync(path.join(workspace, 'package.json')));
};

const publicEntryFiles = (root) =>
  new Set(
    workspacePackageRoots(root).flatMap((packageRoot) => [...packageManifestEntries(packageRoot)]),
  );

const threeSdkEntryFiles = (root) => {
  const candidates = [
    'packages/library/sdk/three/adapters/v185/index.ts',
    'packages/library/sdk/three/core/runtime.ts',
    'packages/library/sdk/three/core/types.ts',
    'packages/library/sdk/three/core/worldTypes.ts',
    'packages/library/sdk/three/core/spriteTypes.ts',
  ];
  return candidates.filter((rel) => fs.existsSync(path.join(root, rel)));
};

const publicExportGraph = (config, entryFiles, baseRoot = repoRoot) => {
  const program = ts.createProgram(config.fileNames, config.options);
  return publicExportGraphFromProgram(program, program.getTypeChecker(), entryFiles, baseRoot);
};

const parseTsPrune = (output) =>
  output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(.*):(\d+) - (.*?)( \(used in module\))?$/.exec(line);
      if (!match) throw new Error(`unrecognized ts-prune output: ${line}`);
      return {
        file: normalizePath(match[1]),
        line: Number(match[2]),
        symbol: match[3],
        usedInModule: match[4] !== undefined,
        source: line,
      };
    });

const inspectUnusedExports = ({
  output,
  productionOutput,
  publicExports,
  declaredExports,
  scripts = [],
}) => {
  const scriptIndex = buildScriptIndex(scripts);
  const isDeclared = (entry) =>
    declaredExports === undefined || declaredExports.get(entry.file)?.has(entry.symbol) === true;
  const isOwned = (entry) => isDeclared(entry) && !publicExports.has(exportKey(entry));
  const entries = parseTsPrune(output);
  const findings = entries
    .filter((entry) => isOwned(entry))
    .filter(
      (entry) =>
        !entry.usedInModule ||
        (!isDeclarationFile(entry.file) && !scriptConsumes(scriptIndex, entry)),
    )
    .map((entry) => ({ ...entry, kind: entry.usedInModule ? 'module-local' : 'unused' }));
  if (productionOutput === undefined) return findings;
  const reported = new Set(entries.map(exportKey));
  const testOnly = parseTsPrune(productionOutput)
    .filter((entry) => !entry.usedInModule && !reported.has(exportKey(entry)) && isOwned(entry))
    .filter((entry) => !isDeclarationFile(entry.file) && !scriptConsumes(scriptIndex, entry))
    .map((entry) => ({ ...entry, kind: 'test-only' }));
  return [...findings, ...testOnly];
};

const repositoryScripts = () => {
  const run = spawnSync('git', ['ls-files', '-z', '--', '*.js', '*.mjs', '*.cjs'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (run.status !== 0) throw new Error('deadcode gate failed to list repository scripts');
  return run.stdout
    .split('\0')
    .filter(file => !file.includes('/tests/') && !file.includes('.test.'))
    .filter(Boolean)
    .map((file) => path.join(repoRoot, file))
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file, 'utf8'));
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
  const { createWorkspaceContext } = require('./workspaceContext');
  const ctx = createWorkspaceContext(repoRoot);
  const program = ctx.deadcodeProgram('scripts/config/tsconfig.deadcode.json');
  const scripts = repositoryScripts();
  const entryFiles = new Set([
    ...publicEntryFiles(repoRoot),
    'apps/cli/src/main.ts',
    ...threeSdkEntryFiles(repoRoot),
  ]);
  const findings = analyzeProgramUnusedExports({
    program,
    entryFiles,
    scripts,
    baseRoot: repoRoot,
  }).filter((entry) => isCheckedSource(entry.file));
  const unreachableTs = transitiveUnreachableFromProgram({
    program,
    entryFiles,
    scripts,
    baseRoot: repoRoot,
    scopePrefixes: checkedSourcePrefixes,
  });
  const jsFindings = scriptAndSiteFindings({ repoRoot });
  const orphanDts = orphanDeclarationFiles({ repoRoot });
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
  inspectUnusedExports,
  orphanDeclarationFiles,
  packageExportEntries,
  publicExportGraph,
  scriptAndSiteFindings,
  unreachableModules,
};
